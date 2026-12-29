import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { StringDecoder } from 'node:string_decoder';
import { HttpError, matches, readBody, ServiceLimitError } from './http.mjs';
import { estimatedReplyMicros, openAIReplyMicros, routerReplyMicros } from './reply-budget.mjs';

export const draftOutputLimit = 4500;

async function* observeMessages(stream, record) {
  const decoder = new StringDecoder('utf8');
  let partial = '';
  let usage;
  let complete = false;
  for await (const chunk of stream) {
    const lines = (partial + decoder.write(Buffer.from(chunk))).split('\n');
    partial = lines.pop();
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      let frame;
      try { frame = JSON.parse(line.slice(5)); } catch { continue; }
      if (frame?.type === 'message_start') usage = frame.message?.usage;
      if (frame?.type === 'message_delta' && frame.usage) {
        usage = { ...usage, ...Object.fromEntries(Object.entries(frame.usage).filter(([, value]) => value != null)) };
      }
      if (frame?.type === 'message_stop') complete = true;
    }
    yield chunk;
  }
  if (complete) record(usage);
}

export async function startModelMeter({ upstream, provider, budget, model, source, signal, fetcher = fetch }) {
  const token = randomBytes(32).toString('base64url');
  const server = createServer(handle);
  let limitError;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  async function handle(req, res) {
    try {
      const requestUrl = new URL(req.url, 'http://localhost');
      if (req.method !== 'POST' || requestUrl.pathname !== '/v1/messages') throw new HttpError(404, 'Unknown model route');
      const supplied = req.headers['x-api-key'] || req.headers.authorization?.replace(/^Bearer /, '') || '';
      if (!matches(supplied, token)) throw new HttpError(401, 'Invalid model credential');
      const raw = await readBody(req);
      const body = JSON.parse(raw);
      body.max_tokens = Math.min(body.max_tokens, draftOutputLimit);
      if (!Number.isSafeInteger(body.max_tokens) || body.max_tokens < 1) throw new HttpError(400, 'Invalid token limit');
      const settle = budget.reserve(provider, estimatedReplyMicros(provider, model, raw.length, body.max_tokens), { model, source });

      const headers = { Authorization: `Bearer ${upstream.token}`, 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01' };
      for (const name of ['anthropic-beta', 'x-anthropic-beta']) {
        if (req.headers[name]) headers[name] = req.headers[name];
      }
      const result = await fetcher(`${upstream.url}/v1/messages${requestUrl.search}`, {
        method: 'POST', body: JSON.stringify(body), redirect: 'error', signal, headers,
      });
      const record = usage => settle(provider === 'openrouter' ? routerReplyMicros(usage) : openAIReplyMicros(model, usage), usage);
      const contentType = result.headers.get('content-type') ?? 'application/json';
      if (!result.ok) {
        if ([400, 401, 402, 403, 404, 413, 422, 429].includes(result.status)) settle(0);
        await result.body?.cancel();
        if (result.status === 402) limitError = new ServiceLimitError(provider === 'openai' ? 'OpenAI' : 'OpenRouter', 'credits');
        throw new HttpError(result.status, 'Model request was rejected');
      }
      if (contentType.includes('text/event-stream') && result.body) {
        res.writeHead(result.status, { 'Content-Type': contentType });
        await pipeline(Readable.from(observeMessages(result.body, record), { objectMode: false }), res);
      } else {
        const payload = await result.json();
        record(payload.usage);
        res.writeHead(result.status, { 'Content-Type': 'application/json' }).end(JSON.stringify(payload));
      }
    } catch (error) {
      if (error instanceof ServiceLimitError) limitError = error;
      if (res.destroyed) return;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const status = error instanceof ServiceLimitError ? 402 : error instanceof HttpError ? error.status : 502;
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        type: 'error', error: { type: 'api_error', message: status === 402 ? 'Model usage limit reached' : 'Model request failed' },
      }));
    }
  }

  return {
    url: `http://127.0.0.1:${server.address().port}`, token, limitError: () => limitError,
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}
