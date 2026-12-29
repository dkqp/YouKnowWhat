import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { HttpError, ServiceLimitError, externalId, matches, readBody, readJson } from './http.mjs';
import { adminPage, createOperatorAuth } from './operator-auth.mjs';
import { collectionSettings, createCollection } from './collection.mjs';
import { instagram, xPlatform } from './platforms.mjs';
import { renderPublicSources } from './public-sources.mjs';
import { createReplySettings } from './reply-settings.mjs';
import { exampleReply, publicSourceLinks } from './replies.mjs';
import { inboxRetentionMs, openStore } from './store.mjs';
import { createUsage } from './usage.mjs';
import { xChatTest } from './x-chat.mjs';

export function buildApp(env = process.env, fetcher = fetch, options = {}) {
  const host = env.HOST || '127.0.0.1';
  const port = Number(env.PORT || 8788);
  const base = new URL(env.PUBLIC_ORIGIN || `http://localhost:${port}`);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname);
  const password = env.OPERATOR_PASSWORD;
  if (base.href !== `${base.origin}/` || !['https:', 'http:'].includes(base.protocol)) {
    throw new Error('PUBLIC_ORIGIN에는 서비스의 도메인과 포트만 입력해 주세요.');
  }
  if (local && !['127.0.0.1', '::1', 'localhost'].includes(host)) throw new Error('로컬 시연은 루프백 주소에만 바인딩할 수 있습니다.');
  if (!local && (base.protocol !== 'https:' || !password || password.length < 16 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(env.CONTACT_EMAIL ?? ''))) {
    throw new Error('외부 서비스 주소에는 HTTPS, 연락 이메일, 16자 이상의 운영자 암호가 필요합니다.');
  }
  const publicSiteOrigin = env.PUBLIC_SITE_ORIGIN?.trim();
  const publicSite = new URL(publicSiteOrigin || base.href);
  if (publicSiteOrigin && (publicSite.protocol !== 'https:' || publicSite.href !== `${publicSite.origin}/`)) {
    throw new Error('PUBLIC_SITE_ORIGIN에는 공개 사이트의 HTTPS 주소만 입력해 주세요.');
  }
  const publicSiteHref = publicSite.href.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
  const sourcesPage = new URL('/sources', publicSite);
  const admin = env.PUBLIC_ADMIN_ENABLED === 'true' && publicSite.protocol === 'https:'
    ? createOperatorAuth(env.ADMIN_DB_PATH || './data/admin.sqlite') : null;
  const publicAdminOrigin = admin ? publicSite.origin : null;
  const directAdmin = publicAdminOrigin === base.origin;
  const graphVersion = env.IG_GRAPH_VERSION || 'v26.0';
  if (!/^v\d+\.\d+$/.test(graphVersion)) throw new Error('IG_GRAPH_VERSION 형식을 확인해 주세요.');
  const schedule = collectionSettings(env);
  const store = openStore(env.DB_PATH || './data/app.sqlite', env.TOKEN_ENCRYPTION_KEY);
  for (const item of store.publishedWithLegacySources()) {
    const published = new Set(item.draft.split(/\s+/));
    const links = publicSourceLinks(item.sources).filter(({ url }) => published.has(url));
    if (links.length) store.attachLegacySources(item.id, store.newSourceCode(), links);
  }
  const ig = instagram({ version: graphVersion, accountId: env.IG_ACCOUNT_ID, handle: env.IG_HANDLE,
    token: env.IG_ACCESS_TOKEN, secret: env.META_APP_SECRET, verifyToken: env.META_VERIFY_TOKEN }, fetcher);
  const x = xPlatform({ clientId: env.X_CLIENT_ID, clientSecret: env.X_CLIENT_SECRET,
    userId: env.X_BOT_USER_ID, origin: base.origin }, store, fetcher);
  const xChat = xChatTest({ token: env.X_CHAT_BOT_TOKEN?.trim(), pin: env.X_CHAT_BOT_PIN?.trim(),
    botId: env.X_CHAT_BOT_USER_ID?.trim() || env.X_BOT_USER_ID, testerId: env.X_CHAT_TEST_USER_ID }, fetcher, options.connectChat);
  const publishDefaults = { instagram: env.IG_ALLOW_PUBLISH === 'true', x: env.X_ALLOW_PUBLISH === 'true' };
  const publishControls = {
    instagram: publishDefaults.instagram || env.IG_ALLOW_OPERATOR_PUBLISH === 'true',
    x: publishDefaults.x || env.X_ALLOW_OPERATOR_PUBLISH === 'true',
  };
  const publish = {
    instagram: publishControls.instagram && (store.loadPublishing('instagram') ?? publishDefaults.instagram),
    x: publishControls.x && (store.loadPublishing('x') ?? publishDefaults.x),
  };
  const chatReady = xChat.configured && xChat.pinConfigured;
  const chatSendDefault = env.X_CHAT_ALLOW_SEND === 'true';
  const chatSendAllowed = chatReady && (chatSendDefault || env.X_CHAT_ALLOW_OPERATOR_SEND === 'true');
  const xAutoApproved = env.X_AUTO_REPLY_APPROVED === 'true';
  const xAutoBasis = xAutoApproved ? 'written-approval'
    : env.X_AUTO_REPLY_POLICY === 'developer-guidelines' ? 'developer-guidelines' : null;
  const chatAutoApproved = env.X_CHAT_AUTO_REPLY_APPROVED === 'true';
  const usage = createUsage(store);
  const replies = createReplySettings(env, store, fetcher, options.draftBatch, usage);
  const testComment = env.IG_AUTO_PUBLISH_TEST_COMMENT_ID?.trim();
  if (testComment && !externalId(testComment)) throw new Error('IG_AUTO_PUBLISH_TEST_COMMENT_ID에는 댓글 ID를 입력해 주세요.');
  const instagramAutoAllowed = Boolean(env.IG_AUTO_PUBLISH === 'true' && publishDefaults.instagram && schedule.minutes && ig.ready && !testComment);
  const autoPublishSince = Date.now();
  const automationDefaults = { mode: 'manual', minutes: 5, search: false, includeSources: false, activatedAt: null };
  let savedAutomation = store.loadAutomation('instagram');
  let savedX = store.loadAutomation('x');
  let savedChat = store.loadAutomation('xchat');
  const automation = () => savedAutomation ?? automationDefaults;
  const xAutomation = () => savedX ?? { mode: schedule.minutes ? 'draft' : 'manual', minutes: schedule.minutes || 15, search: false };
  const chatAutomation = () => savedChat ?? { mode: 'manual', minutes: 15, sendEnabled: chatSendDefault };
  const sendChat = () => chatSendAllowed && chatAutomation().sendEnabled;
  const canAutoX = () => Boolean(xAutoBasis && publish.x && x.status());
  const canAutoChat = () => chatAutoApproved && sendChat();
  const instagramMinutes = () => ig.ready && automation().mode !== 'manual' ? automation().minutes : 0;
  const xMinutes = () => x.status() && xAutomation().mode !== 'manual' ? xAutomation().minutes : 0;
  const chatMinutes = () => chatReady && chatAutomation().mode !== 'manual' ? chatAutomation().minutes : 0;
  const timers = new Map();
  const socialLimits = { instagram: {}, x: {}, xchat: {} };
  const socialNames = { instagram: 'Instagram', x: 'X', xchat: 'X Chat' };
  const expectedAuth = password ? `Basic ${Buffer.from(`operator:${password}`).toString('base64')}` : null;
  const busyItems = new Set();
  let polling = false;
  let pollingChat = false;
  let lastChat = null;
  let nextCleanup = 0;
  const collectionOptions = { limit: schedule.limit, store, busyItems, preparePrompt, runDrafts: usage.run };
  const legacyPlatforms = () => [!savedAutomation && 'instagram', !savedX && 'x', !savedChat && 'xchat'].filter(Boolean);
  const collection = createCollection({ ...schedule, ...collectionOptions, getDraftBatch: () => replies.current().draftBatch,
    pollX: (options) => !savedX && x.status() ? pollX(options) : null,
    pending: (now, limit) => store.pending(now, limit, legacyPlatforms()),
    publishDraft: instagramAutoAllowed ? (id) => !savedAutomation && publishCollectedInstagramDraft(id, autoPublishSince) : null,
  });
  const instagramCollection = createCollection({ ...collectionOptions,
    getMinutes: instagramMinutes, pollX: () => null, pending: (now, limit) => store.pending(now, limit, ['instagram']),
    getDraftBatch: () => scheduledDrafter(automation().search),
    publishDraft: (id) => {
      const { mode, activatedAt, includeSources } = automation();
      if (mode !== 'publish' || testComment) return false;
      return publishCollectedInstagramDraft(id, activatedAt, includeSources);
    },
  });
  const xCollection = createCollection({ ...collectionOptions,
    getMinutes: xMinutes, pollX, pending: (now, limit) => store.pending(now, limit, ['x']),
    getDraftBatch: () => scheduledDrafter(xAutomation().search),
    publishDraft: (id, { incompletePoll }) => incompletePoll ? false : autoSendXItem(id, 'x'),
  });

  const files = new Map([
    ['/', ['index.html', 'text/html; charset=utf-8']],
    ['/privacy', ['privacy.html', 'text/html; charset=utf-8']],
    ['/terms', ['terms.html', 'text/html; charset=utf-8']],
    ['/data-deletion', ['data-deletion.html', 'text/html; charset=utf-8']],
    ['/operator', ['operator.html', 'text/html; charset=utf-8']],
    ['/style.css', ['style.css', 'text/css; charset=utf-8']],
    ['/demo.js', ['demo.js', 'text/javascript; charset=utf-8']],
    ['/operator.js', ['operator.js', 'text/javascript; charset=utf-8']],
    ['/operator.css', ['operator.css', 'text/css; charset=utf-8']],
  ].map(([route, [file, mime]]) => {
    const content = readFileSync(new URL(`../public/${file}`, import.meta.url), 'utf8');
    return [route, { mime, content: route === '/operator' ? content.replace('%%PUBLIC_SITE_HREF%%', () => publicSiteHref) : content }];
  }));

  async function callSocial(platform, operation, run, manual) {
    const limits = socialLimits[platform];
    const previous = limits[operation];
    if (!manual && previous?.retryAt > Date.now()) throw new ServiceLimitError(socialNames[platform], previous.kind, previous.retryAt);
    try {
      const value = await run();
      if (limits[operation] === previous) delete limits[operation];
      return value;
    } catch (error) {
      if (error instanceof ServiceLimitError) {
        const limit = { kind: error.kind, retryAt: error.retryAt };
        limits[operation] = limit;
        if (error.kind === 'credits') limits[operation === 'read' ? 'write' : 'read'] = limit;
      }
      throw error;
    }
  }

  async function pollX({ manual = false } = {}) {
    if (polling) throw new HttpError(409, '이미 X 멘션을 조회하고 있습니다.');
    polling = true;
    try {
      const cursor = store.readCursor(env.X_BOT_USER_ID ?? '') ?? {};
      const page = await callSocial('x', 'read', () => x.page(cursor), manual);
      const items = applyOptOuts(page.items);
      const newest = cursor.newest ?? (externalId(page.newest) ? page.newest : cursor.since);
      if (!cursor.initialized) {
        store.saveCursor(env.X_BOT_USER_ID, { initialized: true, since: newest, sinceTime: new Date().toISOString().replace(/\.\d+Z$/, 'Z') });
        return { count: 0, baseline: true, more: false };
      }
      const count = store.ingest(items);
      const more = typeof page.next === 'string' && page.next.length > 0;
      if (more) store.saveCursor(env.X_BOT_USER_ID, { ...cursor, next: page.next, newest });
      else store.saveCursor(env.X_BOT_USER_ID, { initialized: true, since: newest, sinceTime: cursor.sinceTime });
      return { count, baseline: false, more };
    } finally {
      polling = false;
    }
  }

  function applyOptOuts(items) {
    return items.filter(({ prompt, platform, account, actor }) => {
      if (!/^(stop|opt[ -]?out|수신 거부|수신거부)$/iu.test(prompt.normalize('NFKC').trim())) return true;
      if (actor) store.optOutOfAutoReply(platform, account, actor);
      return false;
    });
  }

  function inputText(value, limit = 800) {
    if (typeof value !== 'string' || !value.trim() || [...value].length > limit) {
      throw new HttpError(400, `텍스트는 1~${limit}자로 입력해 주세요.`);
    }
    return value.normalize('NFC').trim();
  }

  async function preparePrompt(item, manual = false) {
    const prompt = item.prompt ?? (item.platform === 'instagram' ? await callSocial('instagram', 'read', () => ig.read(item), manual) : '');
    if (!prompt) store.ignore(item.id);
    else if (item.prompt == null) store.rememberPrompt(item.id, prompt);
    return prompt;
  }

  async function draftReply(prompt, draftBatch, search) {
    const research = search ? await search(prompt) : null;
    const [draft] = await draftBatch([prompt], research?.text);
    return research && draft.origin !== 'mechanical' ? { ...draft, sources: research.sources } : draft;
  }

  async function draftWithOptionalResearch(prompts, draftBatch, search) {
    const drafts = await draftBatch(prompts, undefined, { assessResearch: true });
    return Promise.all(drafts.map(({ needsResearch, ...draft }, index) => needsResearch === true
      ? draftReply(prompts[index], draftBatch, search)
      : draft));
  }

  function scheduledDrafter(useSearch) {
    const { draftBatch, search } = replies.current();
    if (!useSearch || !draftBatch) return draftBatch;
    if (!search) return async () => { throw new HttpError(409, '답글 설정에서 웹 검색 제공자를 확인해 주세요.'); };
    return (prompts) => draftWithOptionalResearch(prompts, draftBatch, search);
  }

  async function previewDraft(prompt, useSearch) {
    const { draftBatch, search } = replies.current();
    if (!draftBatch) return exampleReply(prompt);
    const allowSearch = typeof useSearch === 'boolean' ? useSearch : automation().search;
    if (!allowSearch || !search) return draftReply(prompt, draftBatch);
    const [draft] = await draftWithOptionalResearch([prompt], draftBatch, search);
    return draft;
  }

  function draftForOperator(prompt, useSearch) {
    const { draftBatch, search, values } = replies.current();
    if (!draftBatch) return exampleReply(prompt);
    const wantsSearch = typeof useSearch === 'boolean' ? useSearch : values.searchByDefault;
    return draftReply(prompt, draftBatch, wantsSearch ? search : null);
  }

  async function pollChat({ automatic = false } = {}) {
    if (pollingChat) throw new HttpError(409, '이미 테스트 DM을 가져오고 있습니다.');
    pollingChat = true;
    try {
      const items = applyOptOuts(await callSocial('xchat', 'read', () => xChat.readMessages(), !automatic));
      const count = store.ingest(items);
      // Draft one message per operator request. A later call can pick up a saved DM.
      const next = replies.current().draftBatch && items.find(({ id }) => store.get(id)?.status === 'new' && !busyItems.has(id));
      if (next) await manageItem(next.id, 'draft', {});
      const result = { count, drafts: next ? 1 : 0 };
      if (automatic) result.sent = next && await autoSendXItem(next.id, 'xchat') ? 1 : 0;
      lastChat = { ...result, finishedAt: new Date().toISOString() };
      return result;
    } catch (error) {
      lastChat = { error: error instanceof HttpError ? error.message : '테스트 DM을 처리하지 못했습니다.', finishedAt: new Date().toISOString() };
      throw error;
    } finally {
      pollingChat = false;
    }
  }

  async function sendReply(item, value, includeSources = false, canSend = () => true, automatic = false) {
    const chatTest = item.platform === 'xchat';
    const text = inputText(value, item.platform === 'x' ? 135 : 400);
    if ((!chatTest || automatic) && /@|[a-z][a-z\d+.-]*:\/\/|https?:|www\.|[\p{L}\p{N}-]+\.\p{L}{2,}/iu.test(text.normalize('NFKC'))) {
      throw new HttpError(400, '답글 본문에서 URL과 추가 계정 멘션을 제거해 주세요.');
    }
    if (item.platform === 'instagram' && (!ig.ready || item.account !== env.IG_ACCOUNT_ID)) {
      throw new HttpError(409, 'Instagram 수신 계정과 게시 계정을 확인해 주세요.');
    }
    const links = item.platform === 'instagram' && includeSources ? publicSourceLinks(item.sources) : [];
    let source = null;
    let message = text;
    if (links.length) {
      const inProfile = await ig.profileLinksTo(sourcesPage);
      source = { code: store.newSourceCode(), links };
      const label = /\p{Script=Hangul}/u.test(text)
        ? (inProfile ? '출처는 프로필 링크에서 코드' : '출처 코드')
        : (inProfile ? 'Sources in bio · Code' : 'Source code');
      message = `${text}\n\n${label} ${source.code}`;
      if ([...message].length > 400) throw new HttpError(400, '출처 코드 안내를 포함해 답글을 400자 이하로 줄여 주세요.');
    }
    if (!canSend()) throw new HttpError(409, '게시 허용 설정이 변경됐습니다.');
    if (!store.claim(item.id, message, source)) throw new HttpError(409, '이미 처리된 멘션입니다.');
    let attempted = false;
    try {
      const posted = await callSocial(item.platform, 'write', async () => {
        const send = chatTest ? await xChat.prepareReply(item, text)
          : item.platform === 'x' ? await x.preparePublisher(item) : (value) => ig.publish(item, value);
        if (!canSend()) throw new HttpError(409, '게시 허용 설정이 변경됐습니다.');
        attempted = true;
        return await send(message);
      }, !automatic);
      store.complete(item.id, posted);
      return { posted };
    } catch (error) {
      if (!attempted || error instanceof ServiceLimitError) {
        store.retainUnsent(item.id, text, error instanceof ServiceLimitError ? error.kind : null);
        throw error;
      }
      store.complete(item.id, null);
      throw new HttpError(502, chatTest
        ? 'DM 발송 결과를 확인하지 못했습니다. 중복 발송을 피하기 위해 X Chat의 테스트 대화에서 확인해 주세요.'
        : '게시 성공을 확인하지 못했습니다. 중복을 피하기 위해 원글에서 결과를 확인해 주세요.');
    }
  }

  async function publishCollectedInstagramDraft(id, since, includeSources) {
    const canSend = () => publish.instagram && (savedAutomation
      ? savedAutomation.mode === 'publish' && savedAutomation.activatedAt === since && !testComment : instagramAutoAllowed);
    if (!canSend()) return false;
    const item = store.get(id);
    if (item?.platform !== 'instagram' || item.status !== 'ready' || !item.comment || item.received < since) return false;
    await sendReply(item, item.draft, includeSources, canSend, true);
    return true;
  }

  async function autoSendXItem(id, platform) {
    const item = store.get(id);
    if (item?.platform !== platform || item.status !== 'ready' || !item.actor || !Number.isSafeInteger(item.event_at)) return false;
    const chat = platform === 'xchat';
    const current = chat ? chatAutomation : xAutomation;
    const { activatedAt } = current();
    const canSend = () => (chat ? canAutoChat() : canAutoX()) && current().mode === 'publish' && current().activatedAt === activatedAt
      && Number.isSafeInteger(activatedAt) && item.event_at >= activatedAt && item.received >= activatedAt
      && item.event_at <= item.received && item.event_at >= Date.now() - inboxRetentionMs
      && !store.hasOptedOut(platform, item.account, item.actor);
    if (!canSend()) return false;
    await sendReply(item, item.draft, false, canSend, true);
    return platform;
  }

  async function manageItem(id, action, body) {
    const item = store.get(id);
    if (!item) throw new HttpError(404, '멘션을 찾을 수 없습니다.');
    if (busyItems.has(id) || item.status === 'sending') throw new HttpError(409, '이 멘션의 다른 요청을 처리하고 있습니다.');
    if (action === 'delete') return { deleted: Boolean(store.forget(id)) };
    if (!['new', 'ready'].includes(item.status)) throw new HttpError(409, '이미 처리된 멘션입니다.');
    busyItems.add(id);
    try {
      if (action === 'draft') {
        const prompt = await preparePrompt(item, true);
        if (!prompt) return { ignored: true };
        const draft = await usage.run(item, () => draftForOperator(prompt, item.platform === 'xchat' ? false : body.search));
        if (draft) store.saveDraft(id, prompt, draft);
        else store.savePrompt(id, prompt);
        return { draft, prompt };
      }
      if (item.status !== 'ready') throw new HttpError(409, '먼저 원문을 불러와 답글을 검토해 주세요.');
      if (action === 'auto-publish-test') {
        if (!testComment || item.platform !== 'instagram' || item.comment !== testComment) {
          throw new HttpError(409, '자동 게시 시험 대상 댓글이 아닙니다.');
        }
        return await sendReply(item, item.draft);
      }
      const chatTest = item.platform === 'xchat';
      if (chatTest ? !sendChat() : !publish[item.platform]) {
        throw new HttpError(409, chatTest ? '테스트 DM 발송이 꺼져 있습니다.' : '이 플랫폼의 실제 게시가 꺼져 있습니다.');
      }
      const includeSources = typeof body.includeSources === 'boolean' ? body.includeSources : automation().includeSources;
      return await sendReply(item, body.text, includeSources, () => chatTest ? sendChat() : publish[item.platform]);
    } finally {
      busyItems.delete(id);
    }
  }

  const server = createServer(async (req, res, surface) => {
    const send = (status, value, mime = 'application/json; charset=utf-8') => {
      res.writeHead(status, { 'Content-Type': mime });
      res.end(typeof value === 'string' ? value : JSON.stringify(value));
    };
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; object-src 'none'");
    try {
      if (local && req.headers.host !== base.host) throw new HttpError(421, `이 앱은 ${base.origin}에서 열어 주세요.`);
      const url = new URL(req.url, base.origin);
      const { pathname } = url;
      const publicAdmin = surface === 'public-admin' || (surface === undefined && directAdmin);
      const tailnet = surface === 'tailnet';
      const privateRoute = ['/operator', '/operator.js', '/operator.css'].includes(pathname) || pathname.startsWith('/ops/') || pathname.startsWith('/auth/');
      const html = 'text/html; charset=utf-8';
      const redirect = (location) => { res.writeHead(303, { Location: location }); res.end(); };
      if (pathname === '/admin/login') {
        if (!publicAdmin || !admin?.username()) return send(404, { error: '요청한 페이지를 찾지 못했습니다.' });
        // Native form submissions send a null Origin under no-referrer.
        res.setHeader('Referrer-Policy', 'same-origin');
        if (req.method === 'GET') return admin.session(req) ? redirect('/operator') : send(200, adminPage(), html);
        if (req.method !== 'POST') return send(405, { error: '허용되지 않은 요청입니다.' });
        if (req.headers.origin !== publicAdminOrigin) throw new HttpError(403, '운영 페이지에서 로그인해 주세요.');
        try {
          await admin.login(req, res);
          return redirect('/operator');
        } catch (error) {
          if (!(error instanceof HttpError)) throw error;
          return send(error.status, adminPage(error.message), html);
        }
      }
      if (publicAdmin && privateRoute) {
        if (!admin?.username()) return send(404, { error: '요청한 페이지를 찾지 못했습니다.' });
        if (pathname.startsWith('/auth/') && !directAdmin) return send(404, { error: '요청한 페이지를 찾지 못했습니다.' });
        if (pathname !== '/operator.css' && !admin.session(req)) {
          if (pathname === '/operator' && req.method === 'GET') return redirect('/admin/login');
          return send(401, { error: '관리자로 로그인해 주세요.' });
        }
      } else if (privateRoute && expectedAuth && !matches(req.headers.authorization ?? '', expectedAuth)) {
        res.setHeader('WWW-Authenticate', 'Basic realm="You know what?", charset="UTF-8"');
        return send(401, { error: '운영자 로그인이 필요합니다.' });
      }
      if (privateRoute && req.method === 'POST' && ((publicAdmin || req.headers.origin) && req.headers.origin !== (publicAdmin ? publicAdminOrigin : base.origin))) {
        throw new HttpError(403, '서비스 주소에서 운영 요청을 보내 주세요.');
      }
      if (Date.now() >= nextCleanup) {
        store.cleanup();
        nextCleanup = Date.now() + 3600000;
      }

      const asset = files.get(pathname);
      if (req.method === 'GET' && asset) return send(200, asset.content, asset.mime);
      if (req.method === 'GET' && pathname === '/sources') {
        const code = (url.searchParams.get('code') ?? '').trim().toUpperCase();
        const reply = /^[0-9A-F]{8}$/.test(code) ? store.publicReply(code) : null;
        const recent = code ? [] : store.recentPublicReplies();
        return send(code && !reply ? 404 : 200, renderPublicSources({ code: code.slice(0, 8), reply, recent }), 'text/html; charset=utf-8');
      }
      if (req.method === 'GET' && pathname === '/api/info') return send(200, { contact: env.CONTACT_EMAIL || null });
      if (req.method === 'GET' && pathname === '/healthz') return send(200, { status: 'ok' });
      if (req.method === 'POST' && pathname === '/api/demo') {
        const body = await readJson(req);
        return send(200, { draft: exampleReply(inputText(body.text)) });
      }
      if (pathname === '/webhooks/instagram') {
        if (req.method === 'GET') return send(200, ig.verify(url.searchParams), 'text/plain; charset=utf-8');
        if (req.method === 'POST') {
          const events = ig.events(await readBody(req), req.headers['x-hub-signature-256']);
          const queuedMentions = store.ingest(events);
          res.once('finish', () => console.info(JSON.stringify({
            event: 'instagram_webhook',
            at: new Date().toISOString(),
            status: res.statusCode,
            matchedMentions: events.length,
            queuedMentions,
          })));
          return send(200, { received: true });
        }
      }
      if (pathname === '/auth/x/callback' && req.method === 'GET') {
        const cookie = req.headers.cookie?.split(';').map((part) => part.trim()).find((part) => part.startsWith('ykw_x_state='))?.slice(12);
        await x.finish(url.searchParams, cookie);
        scheduleAutomation('x', savedX ? xMinutes() : 0, xCollection.collect, () => xCollection.status().running);
        res.setHeader('Set-Cookie', `ykw_x_state=; Path=/auth/x/callback; Max-Age=0; HttpOnly; SameSite=Lax${base.protocol === 'https:' ? '; Secure' : ''}`);
        res.writeHead(303, { Location: '/operator#accounts/x' });
        return res.end();
      }
      if (pathname === '/ops/status' && req.method === 'GET') {
        const { values, agentDraft, draftBatch, searchProvider } = replies.current();
        const igAutomation = automation();
        const autoPublish = savedAutomation ? igAutomation.mode === 'publish' && ig.ready && !testComment && (!igAutomation.search || searchProvider)
          : instagramAutoAllowed;
        return send(200, { x: { configured: x.configured, account: x.status(), accountIdConfigured: externalId(env.X_BOT_USER_ID) },
          instagram: ig.ready, instagramHandle: ig.ready ? env.IG_HANDLE : null, publish, publishControls,
          instagramAuto: { enabled: Boolean(autoPublish && publish.instagram && draftBatch), testConfigured: Boolean(testComment) },
          instagramAutomation: { ...igAutomation, collection: instagramCollection.status() },
          xAutomation: { ...xAutomation(), autoApproved: xAutoApproved, autoBasis: xAutoBasis, autoAllowed: canAutoX(),
            collection: savedX ? xCollection.status() : { ...collection.status(), minutes: xMinutes() } },
          xChat: { configured: xChat.configured, pinConfigured: xChat.pinConfigured, sendEnabled: sendChat(), sendAllowed: chatSendAllowed, autoApproved: chatAutoApproved,
            automation: { ...chatAutomation(), sendEnabled: sendChat(), running: pollingChat, last: lastChat } },
          model: agentDraft ? 'claude-agent-sdk' : null, replyMode: values.replyMode, search: Boolean(searchProvider),
          searchProvider, collection: collection.status(), socialLimits,
        });
      }
      if (pathname === '/ops/reply-settings' && req.method === 'GET') return send(200, replies.view());
      if (pathname === '/ops/usage' && req.method === 'GET') {
        const report = usage.view(url.searchParams.get('month'));
        const accounts = {
          instagram: [env.IG_ACCOUNT_ID, env.IG_HANDLE],
          x: [env.X_BOT_USER_ID, x.status()],
          xchat: [env.X_CHAT_BOT_USER_ID || env.X_BOT_USER_ID, env.X_CHAT_BOT_HANDLE],
        };
        return send(200, { ...report, rows: report.rows.map(row => {
          const [id, handle] = accounts[row.platform] ?? [];
          return { ...row, accountLabel: row.account === id && handle ? '@' + handle.replace(/^@/, '') : row.account };
        }) });
      }
      if (pathname === '/ops/admin' && req.method === 'GET') {
        return send(200, { username: admin?.username(), publicSession: publicAdmin,
          initialAvailable: Boolean(admin && tailnet && admin.initialAvailable()) });
      }
      if (pathname === '/ops/inbox' && req.method === 'GET') {
        return send(200, { items: store.all().map(({ actor, event_at, ...item }) => item) });
      }
      if (req.method === 'POST' && pathname.startsWith('/ops/')) {
        const body = await readJson(req);
        if (pathname === '/ops/reply-settings') return send(200, replies.save(body));
        if (pathname === '/ops/admin/initial' && admin && tailnet) {
          if (req.headers.origin !== base.origin) throw new HttpError(403, '운영 페이지에서 요청해 주세요.');
          return send(200, admin.claimInitial());
        }
        if (pathname === '/ops/admin/password' && admin && (publicAdmin || tailnet)) {
          if (req.headers.origin !== (publicAdmin ? publicAdminOrigin : base.origin)) throw new HttpError(403, '운영 페이지에서 요청해 주세요.');
          await admin.change(body);
          if (publicAdmin) admin.logout(req, res);
          return send(200, { changed: true });
        }
        if (pathname === '/ops/admin/logout' && admin && publicAdmin) {
          admin.logout(req, res);
          return send(200, { loggedOut: true });
        }
        if (pathname === '/ops/instagram-automation') {
          const { mode, minutes, search, includeSources } = body;
          if (!['manual', 'draft', 'publish'].includes(mode) || !Number.isInteger(minutes) || minutes < 1 || minutes > 60
            || typeof search !== 'boolean' || typeof includeSources !== 'boolean') {
            throw new HttpError(400, 'Instagram 자동화 방식, 1~60분 간격과 검색·출처 설정을 확인해 주세요.');
          }
          if (mode !== 'manual' && !ig.ready) throw new HttpError(409, 'Instagram 계정을 먼저 연결해 주세요.');
          if (mode === 'publish' && (!publish.instagram || testComment)) throw new HttpError(409, 'Instagram 공개 게시를 켠 상태에서 자동 게시를 설정해 주세요.');
          if (mode !== 'manual' && search && !replies.current().search) throw new HttpError(409, '답글 설정에서 쓸 수 있는 웹 검색 제공자를 먼저 설정해 주세요.');
          const activatedAt = mode === 'publish' ? savedAutomation?.activatedAt ?? (Date.now() + 1) : null;
          const next = { mode, minutes, search, includeSources, activatedAt };
          store.saveAutomation('instagram', next);
          savedAutomation = next;
          scheduleAutomation('instagram', instagramMinutes(), instagramCollection.collect, () => instagramCollection.status().running);
          return send(200, next);
        }
        if (pathname === '/ops/x-automation' || pathname === '/ops/x-chat-automation') {
          const { mode, minutes, search, sendEnabled } = body;
          if (!['manual', 'draft', 'publish'].includes(mode) || !Number.isInteger(minutes) || minutes < 1 || minutes > 1440) {
            throw new HttpError(400, '수집 방식과 1~1440분 간격을 확인해 주세요.');
          }
          if (pathname === '/ops/x-automation') {
            if (typeof search !== 'boolean') throw new HttpError(400, 'X 웹 검색 설정을 확인해 주세요.');
            if (!x.configured) throw new HttpError(409, '서버에서 공개 답글용 X 계정을 설정해 주세요.');
            if (mode === 'publish' && !canAutoX()) throw new HttpError(409, 'X 자동 답글 서버 설정, 계정 연결, 공개 게시 허용을 확인해 주세요.');
            if (mode !== 'manual' && search && !replies.current().search) throw new HttpError(409, '답글 설정에서 웹 검색 제공자를 선택해 주세요.');
            const next = { mode, minutes, search };
            if (mode === 'publish') next.activatedAt = savedX?.activatedAt ?? (Date.now() + 1);
            store.saveAutomation('x', next);
            savedX = next;
            scheduleAutomation('x', xMinutes(), xCollection.collect, () => xCollection.status().running);
            return send(200, next);
          }
          if (typeof sendEnabled !== 'boolean') throw new HttpError(400, '테스트 DM 답장 설정을 확인해 주세요.');
          if (!chatReady) throw new HttpError(409, '서버에서 X Chat 봇과 테스트 대화를 설정해 주세요.');
          if (sendEnabled && !chatSendAllowed) throw new HttpError(409, '서버에서 테스트 DM 수동 발송을 허용해 주세요.');
          if (mode === 'publish' && (!chatAutoApproved || !sendEnabled)) throw new HttpError(409, 'X의 자동 DM 답장 승인과 DM 발송 허용을 확인해 주세요.');
          const next = { mode, minutes, sendEnabled };
          if (mode === 'publish') next.activatedAt = savedChat?.activatedAt ?? (Date.now() + 1);
          store.saveAutomation('xchat', next);
          savedChat = next;
          scheduleAutomation('xchat', chatMinutes(), () => pollChat({ automatic: true }), () => pollingChat);
          return send(200, next);
        }
        if (pathname === '/ops/publishing') {
          const { platform, enabled } = body;
          if ((platform !== 'instagram' && platform !== 'x') || typeof enabled !== 'boolean') {
            throw new HttpError(400, '플랫폼과 공개 게시 여부를 확인해 주세요.');
          }
          if (!publishControls[platform]) throw new HttpError(409, '서버에서 이 플랫폼의 공개 게시를 허용해야 합니다.');
          store.savePublishing(platform, enabled);
          publish[platform] = enabled;
          return send(200, { platform, enabled });
        }
        if (pathname === '/ops/x/connect') {
          if (publicAdmin && !directAdmin) return send(200, { operatorUrl: new URL('/operator#accounts/x', base).href });
          const { url: authorizationUrl, state } = x.begin();
          res.setHeader('Set-Cookie', `ykw_x_state=${state}; Path=/auth/x/callback; Max-Age=600; HttpOnly; SameSite=Lax${base.protocol === 'https:' ? '; Secure' : ''}`);
          return send(200, { url: authorizationUrl });
        }
        if (pathname === '/ops/x/poll') return send(200, await pollX({ manual: true }));
        if (pathname === '/ops/x/chat/poll') return send(200, await pollChat());
        if (pathname === '/ops/x/collection/run') {
          if (!x.status()) throw new HttpError(409, '공개 답글용 X 계정을 먼저 연결해 주세요.');
          return send(200, await xCollection.collect({ manual: true }));
        }
        if (pathname === '/ops/instagram/collection/run') {
          if (!ig.ready) throw new HttpError(409, 'Instagram 계정을 먼저 연결해 주세요.');
          return send(200, await instagramCollection.collect({ manual: true }));
        }
        if (pathname === '/ops/collection/run') return send(200, await collection.collect());
        if (pathname === '/ops/preview') {
          return send(200, { draft: await usage.run({ platform: 'preview', account: '' }, () => previewDraft(inputText(body.text), body.search)) });
        }
        const match = pathname.match(/^\/ops\/inbox\/([a-z0-9:]+)\/(draft|publish|delete|auto-publish-test)$/);
        if (match) return send(200, await manageItem(match[1], match[2], body));
      }
      return send(404, { error: '요청한 페이지를 찾지 못했습니다.' });
    } catch (error) {
      if (!(error instanceof HttpError)) console.error('Request failed', error.name);
      if (res.headersSent) return res.end();
      return send(error instanceof HttpError ? error.status : 500, {
        error: error instanceof HttpError ? error.message : '요청을 처리하지 못했습니다.',
      });
    }
  });
  function scheduleAutomation(platform, minutes, run, running) {
    clearInterval(timers.get(platform));
    timers.delete(platform);
    if (!server.listening || !minutes) return;
    timers.set(platform, setInterval(() => {
      if (!running()) void run().catch(() => console.error(`${platform} automation failed`));
    }, minutes * 60000));
  }
  server.on('listening', () => {
    scheduleAutomation('instagram', instagramMinutes(), instagramCollection.collect, () => instagramCollection.status().running);
    scheduleAutomation('x', savedX ? xMinutes() : 0, xCollection.collect, () => xCollection.status().running);
    scheduleAutomation('xchat', chatMinutes(), () => pollChat({ automatic: true }), () => pollingChat);
    scheduleAutomation('collection', schedule.minutes, collection.collect, () => collection.status().running);
  });
  server.on('close', () => timers.forEach(clearInterval));
  return { server, host, port, origin: base.origin };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { server, host, port, origin } = buildApp();
  server.listen(port, host, () => console.log(`You know what? ${origin}`));
}
