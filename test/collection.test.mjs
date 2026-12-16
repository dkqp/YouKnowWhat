import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { createCodexDrafter } from '../src/codex.mjs';
import { buildApp } from '../src/server.mjs';
import { openStore } from '../src/store.mjs';

test('local Codex subprocess keeps ChatGPT auth and cannot inherit posting credentials', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'ykw-test-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const codex = join(folder, 'codex');
  await writeFile(codex, `#!/usr/bin/env node
const fs = require('node:fs');
const assert = require('node:assert/strict');
for (const key of ['IG_ACCESS_TOKEN', 'X_CLIENT_SECRET', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN']) {
  assert.equal(process.env[key], undefined);
}
const args = process.argv.slice(2);
if (args[0] === 'login') {
  console.log(process.env.HOME.endsWith('api-user') ? 'Logged in using an API key' : 'Logged in using ChatGPT');
  return;
}
assert.ok(args.includes('--ignore-user-config'));
assert.ok(args.includes('--ephemeral'));
assert.ok(args.includes('read-only'));
assert.ok(args.includes('shell_tool'));
const output = args[args.indexOf('--output-last-message') + 1];
const items = JSON.parse(fs.readFileSync(0, 'utf8'));
fs.writeFileSync(output, JSON.stringify({ replies: items.reverse().map(({ number, prompt }) => ({ number, text: prompt })) }));
`, { mode: 0o700 });
  const env = { CODEX_BIN: codex, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: folder,
    IG_ACCESS_TOKEN: 'test-secret', X_CLIENT_SECRET: 'test-secret', OPENAI_API_KEY: 'test-secret',
    CODEX_API_KEY: 'test-secret', CODEX_ACCESS_TOKEN: 'test-secret',
  };
  const drafts = await createCodexDrafter(env)(['코알라?', '문어?']);
  assert.deepEqual(drafts.map(({ text }) => text), ['코알라?', '문어?']);
  await assert.rejects(createCodexDrafter({ ...env, HOME: join(folder, 'api-user') })(['가상 입력']), /ChatGPT로 로그인/);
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

  const fetcher = async (address, options) => {
    const url = new URL(address);
    if (url.pathname === '/v26.0/300') return Response.json({ mentioned_comment: { text: '@test 코알라 질문' } });
    if (url.pathname === '/2/users/600/mentions') {
      reads++;
      if (reads === 1) return Response.json({ meta: { newest_id: '610' } });
      if (reads === 2) return Response.json({ meta: { newest_id: '611' }, data: [{ id: '611', author_id: '800', text: '@test 문어 질문' }], includes: { users: [{ id: '800', protected: false }] } });
      assert.equal(url.searchParams.get('since_id'), '611');
      return Response.json({ meta: { result_count: 0 } });
    }
    if (url.pathname === '/2/tweets' || url.pathname === '/v26.0/300/mentions') {
      assert.equal(options.method, 'POST');
      posts.push(options.body);
      return Response.json(url.hostname === 'api.x.com' ? { data: { id: '900' } } : { id: '901' });
    }
    assert.fail(`unexpected request to ${url.pathname}`);
  };
  const { server } = buildApp(env, fetcher, {
    draftWithCodex: async (prompts) => {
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
