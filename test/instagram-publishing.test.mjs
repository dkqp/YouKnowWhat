import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildApp } from '../src/server.mjs';
import { openStore } from '../src/store.mjs';

const commonQuestion = '코알라랑 나무늘보는 친척이야?';

async function instagramOperator(t, config, externalFetch = null) {
  const env = {
    DB_PATH: ':memory:', PUBLIC_ORIGIN: 'https://bot.example.test', CONTACT_EMAIL: 'operator@example.test',
    OPERATOR_PASSWORD: 'mock-password-long', IG_ACCOUNT_ID: '300', IG_HANDLE: 'test',
    IG_ACCESS_TOKEN: 'test-token', META_APP_SECRET: 'test-secret', META_VERIFY_TOKEN: 'test-verify', ...config,
  };
  const sent = [];
  const proof = createHmac('sha256', env.META_APP_SECRET).update(env.IG_ACCESS_TOKEN).digest('hex');
  const { server } = buildApp(env, async (address, options) => {
    const url = new URL(address);
    if (externalFetch && url.origin !== 'https://graph.facebook.com') return externalFetch(url, options);
    assert.equal(url.origin, 'https://graph.facebook.com');
    if (options.method === 'POST') {
      assert.equal(url.pathname, '/v26.0/300/mentions');
      assert.equal(options.body.get('appsecret_proof'), proof);
      const comment = options.body.get('comment_id');
      sent.push({ comment, text: options.body.get('message') });
      if (comment === '590') return Response.json({ error: { code: 4 } }, { status: 400 });
      return comment === '502' ? new Response(null, { status: 503 }) : Response.json({ id: '901' });
    }
    assert.equal(url.searchParams.get('appsecret_proof'), proof);
    if (url.searchParams.get('fields') === 'website') {
      return Response.json({ website: env.PUBLIC_SITE_ORIGIN ? `${env.PUBLIC_SITE_ORIGIN}/sources` : null });
    }
    const comment = url.searchParams.get('fields')?.includes('comment_id(504)') ? commonQuestion : '테스트 질문';
    return Response.json({ mentioned_comment: { text: `@test ${comment}` }, mentioned_media: { caption: '@test 사진 질문' } });
  }, { draftBatch: async (prompts, notes, { assessResearch = false } = {}) => prompts.map((prompt) => ({
    text: `초안 ${prompt}`, sources: [], ...(assessResearch ? { needsResearch: prompt !== commonQuestion } : {}),
  })) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { Authorization: `Basic ${Buffer.from(`operator:${env.OPERATOR_PASSWORD}`).toString('base64')}`, 'Content-Type': 'application/json' };
  const request = (path, data, extra = {}) => fetch(base + path, data === undefined ? { headers: { ...headers, ...extra } } : {
    method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(data),
  });
  const notify = async (values) => {
    const payload = { object: 'instagram', entry: [{ id: '300', changes: values.map(value => ({ field: 'mentions', value })) }] };
    const signature = createHmac('sha256', env.META_APP_SECRET).update(JSON.stringify(payload)).digest('hex');
    assert.equal((await request('/webhooks/instagram', payload, { 'X-Hub-Signature-256': `sha256=${signature}` })).status, 200);
  };
  const inbox = async () => (await (await request('/ops/inbox')).json()).items;
  return { request, notify, inbox, sent };
}

test('the authenticated Instagram test posts only the selected comment and ignores supplied reply text', async (t) => {
  const { request, notify, inbox, sent } = await instagramOperator(t, {
    IG_AUTO_PUBLISH_TEST_COMMENT_ID: '501', IG_ALLOW_PUBLISH: 'false', IG_AUTO_PUBLISH: 'false',
  });
  await notify([{ media_id: '400', comment_id: '501' }, { media_id: '400', comment_id: '503' }]);
  for (const id of ['501', '503']) assert.equal((await request(`/ops/inbox/ig:300:c:${id}/draft`, {})).status, 200);
  const path = '/ops/inbox/ig:300:c:501/auto-publish-test';
  assert.equal((await request(path, {}, { Authorization: '' })).status, 401);
  assert.equal((await request('/ops/inbox/ig:300:c:503/auto-publish-test', {})).status, 409);
  assert.equal((await request('/ops/inbox/ig:300:c:503/publish', { text: '답글' })).status, 409);
  const results = await Promise.all([request(path, { text: '이 본문은 사용되지 않음' }), request(path, {})]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  assert.deepEqual(sent, [{ comment: '501', text: '초안 테스트 질문' }]);
  assert.deepEqual((await inbox()).map(({ status, posted }) => [status, posted]).sort(), [['ready', null], ['sent', '901']]);
});

test('Instagram throttling keeps the original draft available for a retry', async (t) => {
  const { request, notify, inbox, sent } = await instagramOperator(t, { IG_ALLOW_PUBLISH: 'true' });
  await notify([{ media_id: '400', comment_id: '590' }]);
  assert.equal((await request('/ops/inbox/ig:300:c:590/draft', {})).status, 200);
  assert.equal((await request('/ops/inbox/ig:300:c:590/publish', { text: '검토한 답글' })).status, 503);
  const [item] = await inbox();
  assert.equal(item.status, 'ready');
  assert.equal(item.draft, '검토한 답글');
  assert.equal(item.publish_error, 'rate');
  assert.equal(item.posted, null);
  assert.equal(sent.length, 1);
  const status = await (await request('/ops/status')).json();
  assert.equal(status.socialLimits.instagram.write.kind, 'rate');
});

test('scheduled Instagram automation leaves old and caption drafts for review and does not repeat an uncertain send', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'ykw-ig-auto-test-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const db = join(folder, 'app.sqlite');
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-01-01T00:00:00Z') });
  openStore(db).ingest([{ id: 'ig:300:c:499', platform: 'instagram', account: '300', target: '400', comment: '499' }]);
  t.mock.timers.tick(1);
  const { request, notify, inbox, sent } = await instagramOperator(t, {
    DB_PATH: db, MENTION_INTERVAL_MINUTES: '15', IG_ALLOW_PUBLISH: 'true', IG_AUTO_PUBLISH: 'true',
  });
  const events = [{ media_id: '400', comment_id: '501' }, { media_id: '400', comment_id: '502' }, { media_id: '400' }];
  await notify(events);
  const run = async () => (await request('/ops/collection/run', {})).json();
  const first = await run();
  assert.equal(first.drafts, 4);
  assert.equal(first.instagramPublished, 1);
  assert.equal(first.errors.length, 1);
  const byId = Object.fromEntries((await inbox()).map(item => [item.id, item.status]));
  assert.deepEqual(byId, { 'ig:300:c:499': 'ready', 'ig:300:c:501': 'sent', 'ig:300:c:502': 'review', 'ig:300:m:400': 'ready' });
  await notify(events);
  assert.equal((await run()).instagramPublished, 0);
  assert.deepEqual(sent.map(item => item.comment), ['501', '502']);
  assert.equal((await request('/ops/publishing', { platform: 'instagram', enabled: false })).status, 200);
  await notify([{ media_id: '400', comment_id: '503' }]);
  const after = await run();
  assert.equal(after.drafts, 1);
  assert.equal(after.instagramPublished, 0);
  assert.deepEqual(sent.map(item => item.comment), ['501', '502']);
});

test('the operator can persist each public publishing switch without activating automatic replies', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'ykw-publishing-controls-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const config = { DB_PATH: join(folder, 'app.sqlite'), MENTION_INTERVAL_MINUTES: '15',
    IG_ALLOW_OPERATOR_PUBLISH: 'true', X_ALLOW_OPERATOR_PUBLISH: 'true', IG_AUTO_PUBLISH: 'true',
    PUBLIC_SITE_ORIGIN: 'https://public.example.test' };
  const { request, notify, sent } = await instagramOperator(t, config);
  const path = '/ops/publishing';
  const instagramOn = { platform: 'instagram', enabled: true };
  const status = async (send = request) => (await send('/ops/status')).json();
  assert.deepEqual((await status()).publish, { instagram: false, x: false });
  assert.deepEqual((await status()).publishControls, { instagram: true, x: true });
  assert.match(await (await request('/operator')).text(), /class="public-link" href="https:\/\/public\.example\.test\/"/);
  assert.equal((await request(path, instagramOn, { Authorization: '' })).status, 401);
  assert.equal((await request(path, instagramOn, { Origin: 'https://other.example.test' })).status, 403);
  assert.equal((await request(path, { platform: 'xchat', enabled: true })).status, 400);
  await notify([{ media_id: '400', comment_id: '501' }]);
  assert.equal((await request(path, instagramOn)).status, 200);
  assert.deepEqual((await status()).publish, { instagram: true, x: false });
  assert.equal((await status()).instagramAuto.enabled, false);
  const collected = await (await request('/ops/collection/run', {})).json();
  assert.equal(collected.drafts, 1);
  assert.deepEqual(sent, []);
  assert.equal((await request('/ops/inbox/ig:300:c:501/publish', { text: '검토한 답글' })).status, 200);
  assert.deepEqual(sent, [{ comment: '501', text: '검토한 답글' }]);
  assert.equal((await request(path, { platform: 'x', enabled: true })).status, 200);
  assert.equal((await request(path, { platform: 'instagram', enabled: false })).status, 200);
  const restarted = await instagramOperator(t, config);
  assert.deepEqual((await status(restarted.request)).publish, { instagram: false, x: true });
  const restricted = await instagramOperator(t, { ...config, X_ALLOW_OPERATOR_PUBLISH: 'false' });
  assert.deepEqual((await status(restricted.request)).publish, { instagram: false, x: false });
  assert.equal((await restricted.request(path, { platform: 'x', enabled: true })).status, 409);
});

test('Instagram automation skips research on simple questions and only posts eligible comments', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: new Date('2026-01-01T00:00:00Z') });
  let searches = 0;
  const { request, notify, inbox, sent } = await instagramOperator(t, {
    IG_ALLOW_OPERATOR_PUBLISH: 'true', WEB_SEARCH_PROVIDER: 'tavily', TAVILY_API_KEY: 'fixture', PUBLIC_SITE_ORIGIN: 'https://public.example.test',
  }, async (url, options) => {
    assert.equal(url.href, 'https://api.tavily.com/search');
    assert.notEqual(JSON.parse(options.body).query, commonQuestion);
    searches++;
    return Response.json({ results: [{ title: 'Reference', url: 'https://research.example.test/article?utm_source=openai#results', content: 'Evidence.' }] });
  });
  const endpoint = '/ops/instagram-automation';
  const settings = { mode: 'draft', minutes: 1, search: true, includeSources: true };
  assert.equal((await request(endpoint, { ...settings, mode: 'publish' })).status, 409);
  assert.equal((await request(endpoint, settings, { Authorization: '' })).status, 401);
  const status = async () => (await (await request('/ops/status')).json());
  async function advanceSchedule() {
    const previous = (await status()).instagramAutomation.collection.last?.finishedAt;
    t.mock.timers.tick(60000);
    for (let attempt = 0; attempt < 30; attempt++) {
      const { last } = (await status()).instagramAutomation.collection;
      if (last && last.finishedAt !== previous) return last;
    }
    assert.fail('No Instagram automation run completed');
  }
  await notify([{ media_id: '400', comment_id: '499' }]);
  assert.equal((await request(endpoint, settings)).status, 200);
  assert.equal((await advanceSchedule()).drafts, 1);
  assert.equal(searches, 1);
  assert.equal((await inbox())[0].status, 'ready');
  assert.deepEqual(sent, []);
  await notify([{ media_id: '400', comment_id: '501' }]);
  assert.equal((await request('/ops/publishing', { platform: 'instagram', enabled: true })).status, 200);
  assert.equal((await request(endpoint, { ...settings, mode: 'publish' })).status, 200);
  t.mock.timers.tick(1);
  await notify([{ media_id: '400', comment_id: '503' }, { media_id: '400', comment_id: '504' }, { media_id: '401' }]);
  const result = await advanceSchedule();
  assert.equal(result.drafts, 4);
  assert.equal(result.instagramPublished, 2);
  const posted = Object.fromEntries(sent.map(({ comment, text }) => [comment, text]));
  assert.match(posted['503'], /^초안 테스트 질문\n\n출처는 프로필 링크에서 코드 (?:[A-F0-9]{8})$/);
  assert.equal(posted['504'], `초안 ${commonQuestion}`);
  assert.equal((await inbox()).find(item => item.comment === '504')?.source_code, null);
  const code = posted['503'].slice(-8);
  const publicReply = await request(`/sources?code=${code.toLowerCase()}`, undefined, { Authorization: '' });
  assert.equal(publicReply.status, 200);
  const markup = await publicReply.text();
  assert.match(markup, /href="https:\/\/research\.example\.test\/article#results"/);
  assert.doesNotMatch(markup, /utm_source|초안 테스트 질문|mentioned_comment/);
  assert.equal(searches, 4);
  assert.equal((await status()).collection.minutes, 0);
  assert.equal((await request('/ops/inbox/ig:300:c:499/publish', { text: '검토한 답글', includeSources: false })).status, 200);
  assert.deepEqual(sent.at(-1), { comment: '499', text: '검토한 답글' });
  assert.equal((await request(endpoint, { ...settings, mode: 'manual' })).status, 200);
  assert.equal((await status()).instagramAuto.enabled, false);
  assert.equal((await status()).instagramAutomation.collection.minutes, 0);
});

test('public source index carries over already shared URLs and removes them when the reply is deleted', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'ykw-public-sources-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const path = join(folder, 'app.sqlite');
  const store = openStore(path);
  const id = 'ig:300:c:501';
  const privateId = 'ig:300:c:503';
  const direct = 'https://evidence.example.test/paper';
  store.ingest([id, privateId].map((record) => ({ id: record, platform: 'instagram', account: '300', target: '400' })));
  const sources = [{ title: '<Article>', url: `${direct}?utm_source=fixture` }, { title: 'Unshared', url: 'https://evidence.example.test/unshared' }];
  store.saveDraft(id, 'private prompt', { text: 'private draft', sources });
  store.saveDraft(privateId, 'unpublished prompt', { text: 'unpublished draft', sources });
  store.claim(id, `Reply\n\n${direct}`);
  store.complete(id, '901');
  const { request, inbox } = await instagramOperator(t, { DB_PATH: path, IG_ALLOW_PUBLISH: 'true' });
  const code = (await inbox()).find((item) => item.id === id).source_code;
  assert.match(code, /^[0-9A-F]{8}$/);
  const recent = await request('/sources', undefined, { Authorization: '' });
  assert.match(await recent.text(), new RegExp(`/sources\\?code=${code}`));
  const publicReply = await request(`/sources?code=${code}`, undefined, { Authorization: '' });
  assert.equal(publicReply.status, 200);
  const markup = await publicReply.text();
  assert.match(markup, /&lt;Article&gt;/);
  assert.doesNotMatch(markup, /Unshared|unpublished|private prompt|ig:300|<Article>/);
  assert.equal((await request(`/ops/inbox/${id}/delete`, {})).status, 200);
  assert.equal((await request(`/sources?code=${code}`, undefined, { Authorization: '' })).status, 404);

  const publish = await request(`/ops/inbox/${privateId}/publish`, { text: 'Answer', includeSources: true });
  assert.equal(publish.status, 200);
  const newlyPublished = (await inbox()).find((item) => item.id === privateId);
  assert.match(newlyPublished.draft, /^Answer\n\nSource code [0-9A-F]{8}$/);
});
