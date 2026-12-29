import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createAgentDrafter } from '../src/agent.mjs';
import { mechanicalReply } from '../src/replies.mjs';
import { buildApp } from '../src/server.mjs';

async function startApp(t, env, fetcher, options) {
  const { server } = buildApp({ DB_PATH: ':memory:', PUBLIC_ORIGIN: 'https://bot.example.test',
    CONTACT_EMAIL: 'operator@example.test', OPERATOR_PASSWORD: 'mock-password-long', ...env }, fetcher, options);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const authorization = `Basic ${Buffer.from('operator:mock-password-long').toString('base64')}`;
  return async (path, body, extraHeaders) => {
    const response = await fetch(`${base}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: authorization, 'Content-Type': 'application/json', ...extraHeaders },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.equal(response.status, 200, path);
    return response.json();
  };
}

test('mechanical replies bypass model and search for preview and collection', async (t) => {
  const text = '테스트 고정 답변';
  const request = await startApp(t, {
    REPLY_MODE: 'mechanical', REPLY_FIXED_TEXT: text, WEB_SEARCH_PROVIDER: 'tavily',
    OPENAI_API_KEY: 'fixture', OPENROUTER_API_KEY: 'fixture', TAVILY_API_KEY: 'fixture',
    MENTION_INTERVAL_MINUTES: '15', IG_ACCOUNT_ID: '300', IG_HANDLE: 'fixture_bot', IG_ACCESS_TOKEN: 'fixture',
    META_APP_SECRET: 'fixture-secret', META_VERIFY_TOKEN: 'fixture',
  }, async (address, options) => {
    const url = new URL(address);
    assert.equal(url.hostname, 'graph.facebook.com');
    assert.equal(url.pathname, '/v26.0/300');
    assert.notEqual(options.method, 'POST');
    return Response.json({ mentioned_comment: { text: '@fixture_bot 왜 퇴사를 못 할까?' } });
  }, { draftBatch: async () => assert.fail('mechanical mode called the SDK') });

  const { replyMode, model, search, searchProvider } = await request('/ops/status');
  assert.deepEqual({ replyMode, model, search, searchProvider }, { replyMode: 'mechanical', model: null, search: false, searchProvider: null });
  assert.deepEqual(await request('/ops/preview', { text: '코알라가 왜 술을 잘 마실까?', search: true }), {
    draft: { text, sources: [], origin: 'mechanical' },
  });
  assert.equal(mechanicalReply('코알라가 왜 술을 잘 마실까?').origin, 'example');
  assert.match(mechanicalReply('Why can’t an octopus quit?').text, /committee/);

  const event = { object: 'instagram', entry: [{ id: '300', changes: [{ field: 'mentions', value: { media_id: '400', comment_id: '500' } }] }] };
  const digest = createHmac('sha256', 'fixture-secret').update(JSON.stringify(event)).digest('hex');
  await request('/webhooks/instagram', event, { 'X-Hub-Signature-256': `sha256=${digest}` });
  assert.equal((await request('/ops/collection/run', {})).drafts, 1);
  const { items } = await request('/ops/inbox');
  assert.equal(items[0].status, 'ready');
  assert.equal(items[0].draft, text);
});

test('OpenRouter configures the SDK through its Messages endpoint without the LiteLLM bridge', async () => {
  const model = '~deepseek/deepseek-flash-latest';
  const draft = createAgentDrafter({ key: 'fixture-key', model, provider: 'openrouter' }, {
    startBridge: async () => assert.fail('OpenRouter started the LiteLLM bridge'),
    agentQuery: ({ options }) => {
      assert.equal(options.env.ANTHROPIC_BASE_URL, 'https://openrouter.ai/api');
      assert.equal(options.env.ANTHROPIC_AUTH_TOKEN, 'fixture-key');
      assert.equal(options.env.ANTHROPIC_API_KEY, '');
      assert.equal(options.env.OPENAI_API_KEY, undefined);
      assert.equal(options.model, model);
      assert.deepEqual(options.tools, []);
      return {
        close() {},
        async *[Symbol.asyncIterator]() {
          yield { type: 'result', subtype: 'success', result: '{"replies":[{"number":0,"text":"A reply."}]}' };
        },
      };
    },
  });
  assert.deepEqual(await draft(['An odd question?']), [{ text: 'A reply.', sources: [] }]);
});

test('OpenRouter previews can use Tavily notes and sources without OpenAI credentials', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'ykw-tavily-test-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const keyPath = join(folder, 'tavily-key');
  await writeFile(keyPath, 'tavily-fixture\n', { mode: 0o600 });
  const query = 'Why can’t an octopus quit?';
  const source = { url: 'https://museums.example.test/octopus', title: 'Octopus anatomy', excerpt: 'An octopus has three hearts.' };
  let searches = 0;
  const request = await startApp(t, { REPLY_MODE: 'openrouter', TAVILY_API_KEY_FILE: keyPath }, async (address, options) => {
    searches++;
    assert.equal(address, 'https://api.tavily.com/search');
    assert.equal(options.headers.Authorization, 'Bearer tavily-fixture');
    assert.deepEqual(JSON.parse(options.body), { query, topic: 'general', search_depth: 'basic', max_results: 5,
      auto_parameters: false, include_answer: false, include_raw_content: false, include_images: false });
    return Response.json({ results: [
      { title: source.title, url: source.url, content: source.excerpt },
      { title: 'Unsafe link', url: 'javascript:alert(0)', content: 'This entry is discarded.' },
    ] });
  }, { draftBatch: async (prompts, notes) => {
    assert.deepEqual(prompts, [query]);
    if (notes) assert.deepEqual(JSON.parse(notes), [source]);
    return [{ text: notes ? 'Three hearts have to agree.' : 'Too many arms to twist.', sources: [] }];
  } });

  const { replyMode, searchProvider } = await request('/ops/status');
  assert.equal(replyMode, 'openrouter');
  assert.equal(searchProvider, 'tavily');
  const plain = await request('/ops/preview', { text: query });
  assert.equal(searches, 0);
  assert.deepEqual(plain.draft.sources, []);
  const researched = await request('/ops/preview', { text: query, search: true });
  assert.equal(searches, 1);
  assert.deepEqual(researched.draft, { text: 'Three hearts have to agree.', sources: [{ title: source.title, url: source.url }] });
});
