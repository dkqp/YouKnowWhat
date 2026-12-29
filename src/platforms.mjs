import { createHash, createHmac, randomBytes } from 'node:crypto';
import { apiJson, externalId, HttpError, matches } from './http.mjs';

export function removeInvocation(text, handle) {
  if (typeof text !== 'string' || !/^[a-z\d_.]+$/i.test(handle ?? '')) return '';
  const escaped = handle.replaceAll('.', '\\.');
  const invocation = new RegExp(`^@${escaped}(?![a-z\\d_.])(?:[\\s,:：—-]+)?`, 'i');
  const trimmed = text.trim();
  return invocation.test(trimmed) ? trimmed.replace(invocation, '').trim().slice(0, 800) : '';
}

export function instagram(config, fetcher) {
  const ready = Boolean(externalId(config.accountId) && config.handle && config.token && config.secret && config.verifyToken);
  const base = `https://graph.facebook.com/${config.version}/${config.accountId}`;
  const headers = { Authorization: `Bearer ${config.token}` };
  const appSecretProof = config.secret && config.token
    ? createHmac('sha256', config.secret).update(config.token).digest('hex')
    : null;
  let cachedProfile;
  return {
    ready,
    verify(params) {
      const token = params.get('hub.verify_token');
      const challenge = params.get('hub.challenge');
      if (!config.verifyToken || params.get('hub.mode') !== 'subscribe' || !token || !challenge || !matches(token, config.verifyToken)) {
        throw new HttpError(403, 'Instagram 확인 요청이 일치하지 않습니다.');
      }
      return challenge;
    },
    events(raw, signature) {
      if (!config.secret) throw new HttpError(503, 'Meta 앱 비밀값을 설정해야 합니다.');
      const expected = `sha256=${createHmac('sha256', config.secret).update(raw).digest('hex')}`;
      if (typeof signature !== 'string' || !matches(signature, expected)) throw new HttpError(401, 'Meta 웹훅 서명이 유효하지 않습니다.');
      if (!ready) throw new HttpError(503, 'Instagram 계정을 설정해야 합니다.');
      let body;
      try { body = JSON.parse(raw); } catch { throw new HttpError(400, 'Instagram 웹훅 형식이 잘못됐습니다.'); }
      const events = [];
      for (const envelope of Array.isArray(body) ? body : [body]) {
        if (envelope?.object !== 'instagram' || !Array.isArray(envelope.entry)) continue;
        for (const entry of envelope.entry) {
          if (entry?.id !== config.accountId || !Array.isArray(entry.changes)) continue;
          for (const change of entry.changes) {
            if (change?.field !== 'mentions') continue;
            const { media_id: media, comment_id: comment } = change.value ?? {};
            if (!externalId(media) || (comment != null && !externalId(comment))) continue;
            events.push({
              id: `ig:${config.accountId}:${comment ? `c:${comment}` : `m:${media}`}`,
              platform: 'instagram', account: config.accountId, target: media, comment: comment ?? null,
            });
          }
        }
      }
      return events;
    },
    async read(item) {
      if (!ready || item.account !== config.accountId) throw new HttpError(409, '수신 계정과 설정된 Instagram 계정이 일치해야 합니다.');
      const url = new URL(base);
      url.searchParams.set('appsecret_proof', appSecretProof);
      const field = item.comment ? 'mentioned_comment' : 'mentioned_media';
      url.searchParams.set('fields', item.comment
        ? `mentioned_comment.comment_id(${item.comment}){text}`
        : `mentioned_media.media_id(${item.target}){caption}`);
      const response = await apiJson(url, { headers }, 'Instagram', fetcher);
      const mention = response[field];
      if (!mention) throw new HttpError(502, 'Instagram에서 멘션 원문을 받지 못했습니다.');
      return removeInvocation(item.comment ? mention.text : mention.caption, config.handle);
    },
    async publish(item, text) {
      const body = new URLSearchParams({ media_id: item.target, message: text });
      if (item.comment) body.set('comment_id', item.comment);
      if (appSecretProof) body.set('appsecret_proof', appSecretProof);
      const response = await apiJson(`${base}/mentions`, { method: 'POST', headers, body }, 'Instagram', fetcher);
      if (!externalId(response.id)) throw new HttpError(502, 'Instagram이 새 답글 ID를 반환하지 않았습니다.');
      return response.id;
    },
    async profileLinksTo(target) {
      if (!ready) return false;
      if (!cachedProfile || Date.now() >= cachedProfile.expires) {
        const url = new URL(base);
        url.searchParams.set('fields', 'website');
        url.searchParams.set('appsecret_proof', appSecretProof);
        try {
          const { website } = await apiJson(url, { headers, timeout: 3500 }, 'Instagram', fetcher);
          const profile = typeof website === 'string' && URL.canParse(website) ? new URL(website) : null;
          cachedProfile = { profile, expires: Date.now() + 60000 };
        } catch {
          return false;
        }
      }
      const { profile } = cachedProfile;
      return Boolean(profile?.origin === target.origin && profile.pathname.replace(/\/$/, '') === target.pathname);
    },
  };
}

export function xPlatform(config, store, fetcher) {
  const configured = Boolean(config.clientId && config.clientSecret && externalId(config.userId) && store.canSaveToken);
  const callback = `${config.origin}/auth/x/callback`;
  const pending = new Map();
  let refreshing;

  async function exchange(params, previousRefresh) {
    const credentials = Buffer.from(`${config.clientId}:${config.clientSecret}`).toString('base64');
    const result = await apiJson('https://api.x.com/2/oauth2/token', {
      method: 'POST', headers: { Authorization: `Basic ${credentials}` },
      body: new URLSearchParams(params),
    }, 'X OAuth', fetcher);
    if (typeof result.access_token !== 'string' || !Number.isFinite(result.expires_in)) {
      throw new HttpError(502, 'X가 유효한 사용자 토큰을 반환하지 않았습니다.');
    }
    return { access: result.access_token, refresh: result.refresh_token ?? previousRefresh, expires: Date.now() + result.expires_in * 1000 };
  }

  async function token() {
    if (!configured) throw new HttpError(503, 'X 앱 환경값을 설정해 주세요.');
    const saved = store.getToken();
    if (!saved || saved.userId !== config.userId) throw new HttpError(409, 'X 봇 계정을 먼저 연결해 주세요.');
    if (saved.expires > Date.now() + 60000) return saved;
    if (!saved.refresh) throw new HttpError(409, 'X 연결이 만료됐습니다. 다시 연결해 주세요.');
    if (!refreshing) {
      refreshing = exchange({ grant_type: 'refresh_token', refresh_token: saved.refresh }, saved.refresh)
        .then((newToken) => {
          const record = { ...saved, ...newToken };
          store.saveToken(record);
          return record;
        }).finally(() => { refreshing = null; });
    }
    return refreshing;
  }

  function request(path, access, options = {}) {
    return apiJson(`https://api.x.com${path}`, {
      ...options,
      headers: { ...options.headers, Authorization: `Bearer ${access}` },
    }, 'X', fetcher);
  }

  return {
    configured,
    status() {
      const saved = configured ? store.getToken() : null;
      return saved?.userId === config.userId ? saved?.handle ?? null : null;
    },
    begin() {
      if (!configured) throw new HttpError(503, 'X Client ID, Secret, 봇 사용자 ID, 암호화 키를 설정해 주세요.');
      for (const [key, value] of pending) if (value.expires < Date.now()) pending.delete(key);
      if (pending.size >= 16) throw new HttpError(429, '진행 중인 X 로그인 요청이 너무 많습니다.');
      const state = randomBytes(32).toString('base64url');
      const verifier = randomBytes(32).toString('base64url');
      pending.set(state, { verifier, expires: Date.now() + 600000 });
      const url = new URL('https://x.com/i/oauth2/authorize');
      url.search = new URLSearchParams({
        response_type: 'code', client_id: config.clientId, redirect_uri: callback,
        scope: 'tweet.read users.read tweet.write offline.access', state,
        code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
      });
      return { url: url.href, state };
    },
    async finish(params, cookie) {
      const state = params.get('state');
      const code = params.get('code');
      const attempt = pending.get(state);
      if (!state || !cookie || !matches(state, cookie) || !attempt || attempt.expires < Date.now()) {
        throw new HttpError(400, 'X 로그인 요청이 만료됐거나 일치하지 않습니다. 운영 화면에서 다시 시작해 주세요.');
      }
      pending.delete(state);
      if (!code) throw new HttpError(400, 'X 연결에 동의하지 않았습니다.');
      const credentials = await exchange({ grant_type: 'authorization_code', code, redirect_uri: callback, code_verifier: attempt.verifier });
      const { data } = await request('/2/users/me', credentials.access);
      if (!externalId(data?.id) || typeof data.username !== 'string' || !data.username) {
        throw new HttpError(502, 'X가 승인한 계정의 사용자 ID와 핸들을 반환하지 않았습니다.');
      }
      if (data.id !== config.userId) {
        throw new HttpError(403, `승인한 X 계정은 @${data.username} (사용자 ID ${data.id})입니다. 설정된 봇 사용자 ID ${config.userId}의 계정으로 다시 승인해 주세요.`);
      }
      store.saveToken({ ...credentials, userId: data.id, handle: data.username });
    },
    async page(cursor) {
      const credentials = await token();
      const params = new URLSearchParams({ max_results: '20', expansions: 'author_id', 'user.fields': 'protected', 'tweet.fields': 'created_at' });
      if (cursor.since) params.set('since_id', cursor.since);
      else if (cursor.sinceTime) params.set('start_time', cursor.sinceTime);
      if (cursor.next) params.set('pagination_token', cursor.next);
      const response = await request(`/2/users/${config.userId}/mentions?${params}`, credentials.access);
      if (!response.meta || response.errors?.length || (response.data != null && !Array.isArray(response.data))) {
        throw new HttpError(502, 'X가 멘션 목록을 완전하게 반환하지 않았습니다.');
      }
      const posts = (response.data ?? []).filter((post) => externalId(post.id));
      const publicAuthors = new Set((response.includes?.users ?? []).filter((user) => user.protected === false).map((user) => user.id));
      const items = [];
      for (const post of posts) {
        if (!publicAuthors.has(post.author_id) || post.author_id === config.userId) continue;
        const prompt = removeInvocation(post.text, credentials.handle);
        if (prompt) items.push({ id: `x:${config.userId}:${post.id}`, platform: 'x', account: config.userId, target: post.id,
          prompt, actor: post.author_id, eventAt: Date.parse(post.created_at) || null });
      }
      return { items, newest: response.meta.newest_id, next: response.meta.next_token };
    },
    async preparePublisher(item) {
      const credentials = await token();
      if (item.account !== credentials.userId) throw new HttpError(409, '수신 계정과 연결된 X 계정이 일치해야 합니다.');
      return async (text) => {
        const result = await request('/2/tweets', credentials.access, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text, reply: { in_reply_to_tweet_id: item.target } }),
        });
        if (!externalId(result.data?.id)) throw new HttpError(502, 'X가 새 답글 ID를 반환하지 않았습니다.');
        return result.data.id;
      };
    },
  };
}
