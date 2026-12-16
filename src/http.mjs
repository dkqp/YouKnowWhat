import { createHash, timingSafeEqual } from 'node:crypto';

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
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
  if (!response.ok) throw new HttpError(502, `${provider}가 요청을 처리하지 못했습니다 (HTTP ${response.status}).`);
  try {
    return await response.json();
  } catch {
    throw new HttpError(502, `${provider} 응답을 해석할 수 없습니다.`);
  }
}

export function externalId(value) {
  return typeof value === 'string' && /^\d{1,30}$/.test(value);
}
