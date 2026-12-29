import { createHash, timingSafeEqual } from 'node:crypto';

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export class ServiceLimitError extends HttpError {
  constructor(provider, kind, retryAt = Date.now() + 30 * 60000) {
    super(503, kind === 'credits' ? `${provider} API 크레딧 또는 사용 한도가 소진됐습니다.` : `${provider} API 요청 제한에 도달했습니다.`);
    this.kind = kind;
    this.retryAt = retryAt;
  }
}

export function matches(left, right) {
  const digest = (value) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(left), digest(right));
}

export async function readBody(req) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > 128 * 1024) throw new HttpError(413, '요청 본문이 너무 큽니다.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function readJson(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw new HttpError(415, 'JSON 요청이 필요합니다.');
  }
  try {
    const value = JSON.parse(await readBody(req));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, 'JSON 요청을 읽을 수 없습니다.');
  }
}

export async function apiJson(url, options, provider, fetcher = fetch) {
  let response;
  try {
    response = await fetcher(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(options.timeout ?? 15000) });
  } catch {
    throw new HttpError(502, `${provider} 연결에 실패했거나 응답 시간이 초과됐습니다.`);
  }
  if (!response.ok) {
    const problem = await response.json().catch(() => null);
    const code = problem?.error?.code ?? problem?.code;
    const problemType = typeof problem?.type === 'string' ? problem.type : '';
    if (response.status === 402 || (provider === 'Tavily' && response.status === 432)
      || ['insufficient_quota', 'billing_hard_limit_reached', 'payment_required', 'organization_spend_limit_exceeded',
        'project_spend_limit_exceeded', 'api_key_spend_limit_exceeded'].includes(code)
      || (/^X\b/.test(provider) && (problem?.title === 'CreditsDepleted' || /\/(credits-depleted|usage-capped)$/.test(problemType)))) {
      throw new ServiceLimitError(provider, 'credits');
    }
    if (response.status === 429 || (provider === 'Instagram' && [4, 17, 32, 613].includes(code))) {
      const retryAfter = response.headers.get('retry-after');
      const now = Date.now();
      const headerTime = /^\d+$/.test(retryAfter ?? '') ? now + Number(retryAfter) * 1000 : Date.parse(retryAfter);
      const reset = Number(response.headers.get('x-rate-limit-reset')) * 1000;
      const validTimes = [headerTime, reset].filter(time => time > now && time <= 8.64e15);
      throw new ServiceLimitError(provider, 'rate', validTimes.length ? Math.max(now + 60000, ...validTimes) : now + 15 * 60000);
    }
    throw new HttpError(502, `${provider}가 요청을 처리하지 못했습니다 (HTTP ${response.status}).`);
  }
  try {
    return await response.json();
  } catch {
    throw new HttpError(502, `${provider} 응답을 해석할 수 없습니다.`);
  }
}

export function externalId(value) {
  return typeof value === 'string' && /^\d{1,30}$/.test(value);
}
