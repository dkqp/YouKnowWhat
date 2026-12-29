import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createAgentDrafter } from '../src/agent.mjs';
import { xPlatform } from '../src/platforms.mjs';
import { buildApp } from '../src/server.mjs';
import { openStore } from '../src/store.mjs';

test('X connection identifies a mismatched account without storing its credentials', async () => {
  const store = openStore(':memory:', randomBytes(32).toString('base64url'));
  const config = { origin: 'https://bot.example.test', clientId: 'client', clientSecret: 'secret', userId: '600' };
  let accountId = '800';
  const x = xPlatform(config, store, async (address) => {
    if (address === 'https://api.x.com/2/oauth2/token') {
      return Response.json({ access_token: 'fixture-token', expires_in: 7200 });
    }
    assert.equal(address, 'https://api.x.com/2/users/me');
    return Response.json({ data: { id: accountId, username: accountId === '600' ? 'fixture_bot' : 'other_account' } });
  });
  const authorize = () => {
    const { state } = x.begin();
    return x.finish(new URLSearchParams({ state, code: 'fixture-code' }), state);
  };
  await assert.rejects(authorize(), { status: 403, message: /@other_account.*800.*600/ });
  assert.equal(store.getToken(), null);
  accountId = '600';
  await authorize();
  assert.equal(x.status(), 'fixture_bot');
});

for (const mode of ['off', 'manual', 'automatic']) test(`X Chat keeps the test conversation isolated with DM sending ${mode}`, async (t) => {
  const allowSend = mode !== 'off';
  const automatic = mode === 'automatic';
  if (automatic) t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 1000 });
  const env = { DB_PATH: ':memory:', PUBLIC_ORIGIN: 'https://bot.example.test', CONTACT_EMAIL: 'operator@example.test',
    OPERATOR_PASSWORD: 'mock-password-long', X_ALLOW_PUBLISH: String(!allowSend), X_CHAT_ALLOW_SEND: String(allowSend),
    X_CHAT_AUTO_REPLY_APPROVED: String(automatic),
    X_BOT_USER_ID: allowSend ? '800' : '600', X_CHAT_BOT_USER_ID: allowSend ? '600' : undefined,
    X_CHAT_BOT_TOKEN: 'xcbot_fixture', X_CHAT_BOT_PIN: 'fixture-pin', X_CHAT_TEST_USER_ID: '700' };
  const outbound = { message_id: 'reply-uuid', encoded_message_create_event: 'encrypted-reply', encoded_message_event_signature: 'signature' };
  let sends = 0;
  const fetcher = async (address, options) => {
    const url = new URL(address);
    assert.equal(url.host, 'api.x.com');
    assert.equal(options.headers.Authorization, 'Bearer xcbot_fixture');
    if (options.method === 'POST') {
      assert.equal(allowSend, true);
      assert.equal(url.pathname, '/2/chat/conversations/600-700/messages');
      assert.deepEqual(JSON.parse(options.body), outbound);
      sends++;
      return Response.json({ data: { id: '712' } }, { status: 201 });
    }
    if (url.pathname === '/2/users/me') return Response.json({ data: { id: '600' } });
    if (url.pathname === '/2/users/600/public_keys') {
      return Response.json({ data: [{ public_key_version: '20', juicebox_config: { token_map: [] } }] });
    }
    assert.equal(url.pathname, '/2/chat/conversations/700/events');
    return Response.json({ data: [
      { id: '710', sender_id: '700', encoded_event: 'test-message', created_at: new Date(2000).toISOString() },
      { id: '712', sender_id: '800', encoded_event: 'other-sender' },
      { id: '711', sender_id: '700', encoded_event: 'ordinary-message' },
    ], meta: { conversation_key_events: ['key-event'] } });
  };
  let unlocks = 0;
  const { server } = buildApp(env, fetcher, {
    connectChat: async () => ({
      unlock: async (pin) => { assert.equal(pin, 'fixture-pin'); unlocks++; },
      setIdentity: ({ userId }) => assert.equal(userId, '600'),
      async decryptEventsAsync({ events }) {
        assert.ok(events.includes('key-event'));
        assert.ok(events.includes('test-message'));
        assert.ok(!events.includes('other-sender'));
        return { errors: {}, events: [
          { originalB64: 'test-message', event: { type: 'message', id: '118caaae-0208-4dff-9308-42c7efecea70',
            conversationId: '600:700', senderId: '700', content: { text: 'YouKnowWhat 테스트: 코알라?' } } },
          ...(events.includes('ordinary-message') ? [{ originalB64: 'ordinary-message', event: { type: 'message',
            id: 'e7b14dae-ab24-4df1-b0a1-5ef0c85d2f63', senderId: '700', content: { text: '개인 메시지' } } }] : []),
        ] };
      },
      encryptReply: (input) => {
        assert.deepEqual(input, { conversationId: '600:700', replyToEvent: 'test-message', replyToCkces: ['key-event'],
          text: automatic ? '밥부터 해독하죠.' : '검토한 DM 답장' });
        return { restConversationId: '600-700', requestBody: outbound };
      },
    }),
    draftBatch: async (prompts) => {
      assert.deepEqual(prompts, ['코알라?']);
      return [{ text: '밥부터 해독하죠.', sources: [] }];
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { Authorization: `Basic ${Buffer.from('operator:mock-password-long').toString('base64')}`, 'Content-Type': 'application/json' };
  const poll = () => fetch(`${base}/ops/x/chat/poll`, { method: 'POST', headers, body: '{}' }).then((res) => res.json());
  const configure = (sendEnabled, processing = 'manual') => fetch(`${base}/ops/x-chat-automation`, { method: 'POST', headers,
    body: JSON.stringify({ mode: processing, minutes: 1, sendEnabled }) });
  assert.equal((await configure(true, 'publish')).status, automatic ? 200 : 409);
  if (automatic) {
    t.mock.timers.tick(60000);
    for (let attempt = 0; attempt < 30; attempt++) {
      const status = await fetch(`${base}/ops/status`, { headers }).then(res => res.json());
      if (status.xChat.automation.last?.sent === 1) break;
    }
    assert.equal(sends, 1);
    assert.deepEqual(await poll(), { count: 0, drafts: 0 });
    assert.equal(sends, 1);
    return;
  }
  assert.deepEqual(await poll(), { count: 1, drafts: 1 });
  assert.deepEqual(await poll(), { count: 0, drafts: 0 });
  assert.equal(unlocks, 1);
  const { items } = await fetch(`${base}/ops/inbox`, { headers }).then((res) => res.json());
  assert.equal(items.length, 1);
  assert.equal(items[0].id, 'xchat:600:710');
  assert.equal(items[0].status, 'ready');
  assert.equal(sends, 0);
  const send = () => fetch(`${base}/ops/inbox/${items[0].id}/publish`, { method: 'POST', headers, body: JSON.stringify({ text: '검토한 DM 답장' }) });
  assert.equal((await configure(false)).status, 200);
  assert.equal((await send()).status, 409);
  assert.equal((await configure(true)).status, allowSend ? 200 : 409);
  const responses = await Promise.all([send(), send()]);
  assert.deepEqual(responses.map(({ status }) => status).sort(), allowSend ? [200, 409] : [409, 409]);
  assert.equal(sends, allowSend ? 1 : 0);
  const after = await fetch(`${base}/ops/inbox`, { headers }).then((res) => res.json());
  assert.equal(after.items[0].status, allowSend ? 'sent' : 'ready');
  assert.equal(after.items[0].posted, allowSend ? '712' : null);
});

for (const basis of ['written-approval', 'developer-guidelines']) test(`automatic X replies using ${basis} only send a fresh public mention a link-free reply`, async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'ykw-x-auto-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 1000 });
  const env = { DB_PATH: join(folder, 'operator.sqlite'), PUBLIC_ORIGIN: 'https://bot.example.test',
    CONTACT_EMAIL: 'operator@example.test', OPERATOR_PASSWORD: 'mock-password-long',
    TOKEN_ENCRYPTION_KEY: randomBytes(32).toString('base64url'), X_CLIENT_ID: 'fixture', X_CLIENT_SECRET: 'fixture',
    X_BOT_USER_ID: '800', X_ALLOW_OPERATOR_PUBLISH: 'true',
    X_AUTO_REPLY_APPROVED: String(basis === 'written-approval'), X_AUTO_REPLY_POLICY: basis === 'developer-guidelines' ? basis : '' };
  const fixtureStore = openStore(env.DB_PATH, env.TOKEN_ENCRYPTION_KEY);
  fixtureStore.saveToken({ userId: '800', handle: 'fixture', access: 'fixture-access', expires: 86400000 });
  fixtureStore.saveCursor('800', { initialized: true, since: '810' });
  const replies = [];
  let creditRestored = false;
  let polls = 0;
  const { server } = buildApp(env, async (address, options) => {
    const url = new URL(address);
    if (options.method === 'POST') {
      assert.equal(url.pathname, '/2/tweets');
      const body = JSON.parse(options.body);
      replies.push(body);
      if (body.reply.in_reply_to_tweet_id === '817' && !creditRestored) return Response.json({ title: 'CreditsDepleted' }, { status: 402 });
      return Response.json({ data: { id: '901' } });
    }
    assert.equal(url.pathname, '/2/users/800/mentions');
    polls++;
    const post = (id, author_id, text, at = 2000) => ({ id, author_id, text: `@fixture ${text}`, created_at: new Date(at).toISOString() });
    return Response.json({ data: [post('811','801','fresh'),post('812','801','old',500),post('813','802','url'),
      post('814','803','private'),post('815','804','stop'),post('816','804','opted out'),post('817','805','needs credits')],
      includes: { users: ['801','802','803','804','805'].map(id => ({ id, protected: id === '803' })) }, meta: { newest_id: '817' } });
  }, { draftBatch: async items => items.map(input => ({ text: input === 'url' ? 'See https://example.test' : 'A dry reply.', sources: [] })) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const headers = { Authorization: `Basic ${Buffer.from(`operator:${env.OPERATOR_PASSWORD}`).toString('base64')}`, 'Content-Type': 'application/json' };
  const request = (path, body) => fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers,
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) });
  const publish = { mode: 'publish', minutes: 1, search: false };
  assert.equal((await request('/ops/x-automation', publish)).status, 409);
  assert.equal((await request('/ops/publishing', { platform: 'x', enabled: true })).status, 200);
  const status = await (await request('/ops/status')).json();
  assert.equal(status.xAutomation.autoBasis, basis);
  assert.equal(status.xAutomation.autoApproved, basis === 'written-approval');
  assert.equal(status.xChat.autoApproved, false);
  assert.equal((await request('/ops/x-automation', publish)).status, 200);
  t.mock.timers.tick(60000);
  for (let attempt = 0; attempt < 30; attempt++) {
    const status = await (await request('/ops/status')).json();
    if (status.xAutomation.collection.last) break;
  }
  assert.deepEqual(replies, ['811','817'].map(id => ({ reply: { in_reply_to_tweet_id: id }, text: 'A dry reply.' })));
  const { items } = await (await request('/ops/inbox')).json();
  assert.deepEqual(Object.fromEntries(items.map(item => [item.target, item.status])), { '811': 'sent', '812': 'ready', '813': 'ready', '816': 'ready', '817': 'ready' });
  assert.equal(items.find(item => item.target === '817').publish_error, 'credits');
  assert.equal((await (await request('/ops/status')).json()).socialLimits.x.write.kind, 'credits');
  t.mock.timers.tick(60000);
  await request('/ops/status');
  assert.equal(polls, 1);
  assert.equal(replies.length, 2);
  creditRestored = true;
  assert.equal((await request('/ops/inbox/x:800:817/publish', { text: 'A dry reply.' })).status, 200);
  assert.equal(replies.length, 3);
});

test('X and X DM keep independent schedules and settings after a restart', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'ykw-connections-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 100 });
  const env = { DB_PATH: join(folder, 'operator.sqlite'), REPLY_MODE: 'mechanical', X_CLIENT_ID: 'fixture', X_CLIENT_SECRET: 'fixture',
    PUBLIC_ORIGIN: 'https://bot.example.test', CONTACT_EMAIL: 'operator@example.test', OPERATOR_PASSWORD: 'mock-password-long',
    TOKEN_ENCRYPTION_KEY: randomBytes(32).toString('base64url'), X_BOT_USER_ID: '800',
    X_CHAT_BOT_USER_ID: '600', X_CHAT_BOT_TOKEN: 'xcbot_fixture', X_CHAT_BOT_PIN: 'fixture', X_CHAT_TEST_USER_ID: '700',
    X_CHAT_ALLOW_OPERATOR_SEND: 'true' };
  const store = openStore(env.DB_PATH, env.TOKEN_ENCRYPTION_KEY);
  store.saveToken({ userId: '800', handle: 'fixture', access: 'fixture-x-access', expires: 86400000 });
  store.saveCursor('800', { initialized: true, since: '811' });
  let mentions = 0;
  let directMessages = 0;
  const start = async () => {
    const { server } = buildApp(env, async (address, { headers, method }) => {
      assert.notEqual(method, 'POST');
      const url = new URL(address);
      if (url.pathname === '/2/users/800/mentions') {
        assert.equal(headers.Authorization, 'Bearer fixture-x-access');
        mentions++;
        return Response.json({ data: [{ id: '812', text: '@fixture 눈은 차갑다', author_id: '801' }],
          includes: { users: [{ id: '801', protected: false }] }, meta: { newest_id: '812' } });
      }
      assert.equal(headers.Authorization, 'Bearer xcbot_fixture');
      if (url.pathname === '/2/users/me') return Response.json({ data: { id: '600' } });
      if (url.pathname === '/2/users/600/public_keys') return Response.json({ data: [{ public_key_version: '20', juicebox_config: {} }] });
      assert.equal(url.pathname, '/2/chat/conversations/700/events');
      directMessages++;
      return Response.json({ data: [] });
    }, { connectChat: async () => ({ unlock: async () => {}, setIdentity() {} }) });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return { close: () => new Promise(resolve => server.close(resolve)), request: async (path, data) => {
      const headers = { Authorization: `Basic ${Buffer.from(`operator:${env.OPERATOR_PASSWORD}`).toString('base64')}`, 'Content-Type': 'application/json' };
      const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
        headers, ...(data ? { method: 'POST', body: JSON.stringify(data) } : {}),
      });
      assert.ok(response.ok, `${path}: ${response.status}`);
      return response.json();
    } };
  };
  let app = await start();
  t.after(() => app.close());
  const x = { mode: 'draft', minutes: 1, search: false };
  const chat = { mode: 'draft', minutes: 2, sendEnabled: false };
  assert.deepEqual(await app.request('/ops/x-automation', x), x);
  assert.deepEqual(await app.request('/ops/x-chat-automation', chat), chat);
  assert.deepEqual([mentions, directMessages], [0, 0]);
  await app.close();
  app = await start();
  const waitForStatus = async (predicate) => {
    for (let i = 0; i < 30; i++) {
      const status = await app.request('/ops/status');
      if (predicate(status)) return status;
    }
    assert.fail('Connection run did not complete');
  };
  t.mock.timers.tick(60000);
  await waitForStatus(s => s.xAutomation.collection.last?.drafts === 1);
  assert.deepEqual([mentions, directMessages], [1, 0]);
  t.mock.timers.tick(60000);
  const status = await waitForStatus(s => Boolean(s.xChat.automation.last));
  assert.deepEqual([mentions, directMessages], [2, 1]);
  assert.equal(status.xChat.sendEnabled, false);
  assert.equal(status.instagramAutomation.mode, 'manual');
  assert.equal(status.publish.x, false);
  assert.equal((await app.request('/ops/inbox')).items[0].status, 'ready');
});

test('Agent SDK receives isolated credentials and verifies reply numbers', async () => {
  let closed = 0;
  let invalid = false;
  const draft = createAgentDrafter({ key: 'provider-key', model: 'example-model' }, {
    startBridge: async ({ key, childEnv }) => {
      assert.equal(key, 'provider-key');
      assert.deepEqual(Object.keys(childEnv).sort(), ['HOME', 'LANG', 'PATH']);
      return { url: 'http://127.0.0.1:5000', token: 'bridge-token', close: () => closed++ };
    },
    agentQuery: ({ prompt, options }) => {
      assert.deepEqual(options.tools, []);
      assert.deepEqual(options.settingSources, []);
      assert.equal(options.strictMcpConfig, true);
      assert.equal(options.persistSession, false);
      assert.equal(options.env.ANTHROPIC_AUTH_TOKEN, 'bridge-token');
      assert.equal(options.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:5000');
      assert.equal(options.env.OPENAI_API_KEY, undefined);
      assert.equal(options.env.X_CLIENT_SECRET, undefined);
      const { items } = JSON.parse(prompt);
      return {
        close() {},
        async *[Symbol.asyncIterator]() {
          const replies = items.reverse().map(({ number, prompt: text }) => ({ number: invalid ? 0 : number, text }));
          yield { type: 'result', subtype: 'success', result: JSON.stringify({ replies }) };
        },
      };
    },
  });
  const drafts = await draft(['코알라?', '문어?']);
  assert.deepEqual(drafts.map(({ text }) => text), ['코알라?', '문어?']);
  invalid = true;
  await assert.rejects(draft(['코알라?', '문어?']), /멘션별 초안/);
  assert.equal(closed, 2);
});

test('one collection checks X and drains Instagram, then operator explicitly publishes', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'ykw-test-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['setInterval'] });
  const firstDraft = Promise.withResolvers();
  const releaseFirstDraft = Promise.withResolvers();
  const env = {
    DB_PATH: join(folder, 'test.sqlite'), TOKEN_ENCRYPTION_KEY: randomBytes(32).toString('base64url'),
    PUBLIC_ORIGIN: 'https://bot.example.test', CONTACT_EMAIL: 'operator@example.test',
    MENTION_INTERVAL_MINUTES: '15', OPERATOR_PASSWORD: 'mock-password-long',
    IG_ACCOUNT_ID: '300', IG_HANDLE: 'test', IG_ACCESS_TOKEN: 'fake-token', META_APP_SECRET: 'mock-secret', META_VERIFY_TOKEN: 'fake', IG_ALLOW_PUBLISH: 'true',
    X_BOT_USER_ID: '600', X_CLIENT_ID: 'fake', X_CLIENT_SECRET: 'fake', X_ALLOW_PUBLISH: 'true',
  };
  openStore(env.DB_PATH, env.TOKEN_ENCRYPTION_KEY).saveToken({ userId: '600', handle: 'test', access: 'fake', expires: Date.now() + 3600000 });
  let reads = 0;
  let attempts = 0;
  const posts = [];
  const draftInputs = [];
  const instagramProof = createHmac('sha256', env.META_APP_SECRET).update(env.IG_ACCESS_TOKEN).digest('hex');

  const fetcher = async (address, options) => {
    const url = new URL(address);
    if (url.pathname === '/v26.0/300') {
      assert.equal(url.searchParams.get('appsecret_proof'), instagramProof);
      return Response.json({ mentioned_comment: { text: '@test 코알라 질문' } });
    }
    if (url.pathname === '/2/users/600/mentions') {
      reads++;
      if (reads === 1) return Response.json({ meta: { newest_id: '610' } });
      if (reads === 2) return Response.json({ meta: { newest_id: '611' }, data: [{ id: '611', author_id: '800', text: '@test 문어 질문' }], includes: { users: [{ id: '800', protected: false }] } });
      assert.equal(url.searchParams.get('since_id'), '611');
      return Response.json({ meta: { result_count: 0 } });
    }
    if (url.pathname === '/2/tweets' || url.pathname === '/v26.0/300/mentions') {
      assert.equal(options.method, 'POST');
      if (url.hostname === 'graph.facebook.com') assert.equal(options.body.get('appsecret_proof'), instagramProof);
      posts.push(options.body);
      return Response.json(url.hostname === 'api.x.com' ? { data: { id: '900' } } : { id: '901' });
    }
    assert.fail(`unexpected request to ${url.pathname}`);
  };
  const { server } = buildApp(env, fetcher, {
    draftBatch: async (prompts) => {
      draftInputs.push(prompts);
      attempts++;
      if (attempts === 1) {
        firstDraft.resolve();
        await releaseFirstDraft.promise;
        throw new Error('mock provider error');
      }
      return prompts.map((prompt) => ({ text: `초안 ${prompt}`, sources: [] }));
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const address = `http://127.0.0.1:${server.address().port}`;
  const auth = `Basic ${Buffer.from('operator:mock-password-long').toString('base64')}`;
  const headers = { Authorization: auth, 'Content-Type': 'application/json' };
  const request = (path, body, extra = {}) => fetch(`${address}${path}`, body === undefined ? { headers } : {
    method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body),
  });
  const run = () => request('/ops/collection/run', {}).then((res) => res.json());
  const inbox = () => request('/ops/inbox').then((res) => res.json()).then(({ items }) => items);

  const event = { object: 'instagram', entry: [{ id: '300', changes: [{ field: 'mentions', value: { media_id: '400', comment_id: '500' } }] }] };
  const signature = `sha256=${createHmac('sha256', env.META_APP_SECRET).update(JSON.stringify(event)).digest('hex')}`;
  assert.equal((await request('/ops/collection/run', {}, { Authorization: '' })).status, 401);
  assert.equal((await request('/ops/collection/run', {}, { Origin: 'https://other.example.test' })).status, 403);
  assert.equal((await request('/webhooks/instagram', event, { 'X-Hub-Signature-256': 'invalid' })).status, 401);
  for (let n = 0; n < 2; n++) {
    assert.equal((await request('/webhooks/instagram', event, { 'X-Hub-Signature-256': signature })).status, 200);
  }
  assert.equal((await inbox()).length, 1);
  assert.equal(attempts, 0);

  t.mock.timers.tick(15 * 60000 - 1);
  assert.equal(reads, 0);
  t.mock.timers.tick(1);
  await firstDraft.promise;
  assert.equal((await request('/ops/collection/run', {})).status, 409);
  releaseFirstDraft.resolve();
  const first = await request('/ops/status').then((res) => res.json()).then(({ collection }) => collection.last);
  assert.equal(first.baseline, true);
  assert.equal(first.drafts, 0);
  assert.equal(first.errors.length, 1);
  assert.equal((await inbox())[0].status, 'new');
  assert.equal((await run()).drafts, 1);
  assert.equal((await run()).drafts, 0);
  assert.deepEqual(draftInputs, [['코알라 질문'], ['문어 질문']]);
  assert.equal(posts.length, 0);

  const igId = 'ig:300:c:500';
  assert.equal((await request(`/ops/inbox/${igId}/draft`, {})).status, 200);
  const all = await inbox();
  assert.equal(all.filter(({ status }) => status === 'ready').length, 2);
  assert.equal(posts.length, 0);
  const path = '/ops/inbox/x:600:611/publish';
  const responses = await Promise.all([request(path, { text: '검토한 답글' }), request(path, { text: '중복' })]);
  assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 409]);
  assert.equal(posts.length, 1);
  assert.equal(JSON.parse(posts[0]).reply.in_reply_to_tweet_id, '611');
});

test('preview uses the Agent SDK with scheduling disabled and keeps web citations', async (t) => {
  const env = { DB_PATH: ':memory:', OPENAI_API_KEY: 'research-key', PUBLIC_ORIGIN: 'https://bot.example.test',
    CONTACT_EMAIL: 'operator@example.test', OPERATOR_PASSWORD: 'mock-password-long' };
  const { server } = buildApp(env, async (address, options) => {
    assert.equal(address, 'https://api.openai.com/v1/responses');
    const body = JSON.parse(options.body);
    assert.deepEqual(body.tools, [{ type: 'web_search' }]);
    assert.equal(body.store, false);
    return Response.json({ output: [{ type: 'message', content: [{
      type: 'output_text', text: '유칼립투스 잎을 먹는다.',
      annotations: [{ type: 'url_citation', title: '연구', url: 'https://example.test/koala' }],
    }] }] });
  }, {
    draftBatch: async (prompts, research, { assessResearch = false } = {}) => {
      assert.deepEqual(prompts, ['코알라가 왜 술을 잘 마실까?']);
      if (assessResearch) return [{ text: '임시 초안', sources: [], needsResearch: true }];
      assert.equal(research, '유칼립투스 잎을 먹는다.');
      return [{ text: '코알라는 밥부터 해독하죠.', sources: [] }];
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = `http://127.0.0.1:${server.address().port}`;
  const headers = { Authorization: `Basic ${Buffer.from(`operator:${env.OPERATOR_PASSWORD}`).toString('base64')}`, 'Content-Type': 'application/json' };
  const status = await fetch(`${address}/ops/status`, { headers }).then((res) => res.json());
  assert.equal(status.model, 'claude-agent-sdk');
  assert.equal(status.collection.minutes, 0);
  const response = await fetch(`${address}/ops/preview`, {
    method: 'POST', headers,
    body: JSON.stringify({ text: '코알라가 왜 술을 잘 마실까?', search: true }),
  });
  assert.equal(response.status, 200);
  const { draft } = await response.json();
  assert.equal(draft.text, '코알라는 밥부터 해독하죠.');
  assert.deepEqual(draft.sources, [{ title: '연구', url: 'https://example.test/koala' }]);
});
