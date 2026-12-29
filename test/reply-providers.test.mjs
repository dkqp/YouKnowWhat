import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createAgentDrafter } from '../src/agent.mjs';
import { ServiceLimitError } from '../src/http.mjs';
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
  return async (path, body, extraHeaders, status = 200) => {
    const response = await fetch(`${base}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: authorization, 'Content-Type': 'application/json', ...extraHeaders },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.equal(response.status, status, path);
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
      const assessment = options.systemPrompt.includes('"needsResearch":false');
      return {
        close() {},
        async *[Symbol.asyncIterator]() {
          const reply = assessment ? { number: 0, text: 'A reply.', needsResearch: false } : { number: 0, text: 'A reply.' };
          yield { type: 'result', subtype: 'success', result: JSON.stringify({ replies: [reply] }) };
        },
      };
    },
  });
  assert.deepEqual(await draft(['An odd question?']), [{ text: 'A reply.', sources: [] }]);
  assert.deepEqual(await draft(['An odd question?'], undefined, { assessResearch: true }), [{ text: 'A reply.', sources: [], needsResearch: false }]);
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
  }, { draftBatch: async (prompts, notes, { assessResearch = false } = {}) => {
    assert.deepEqual(prompts, [query]);
    if (assessResearch) return [{ text: 'Too many arms to twist.', sources: [], needsResearch: true }];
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

test('operator settings apply immediately, survive a restart, and reset to environment defaults', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'ykw-reply-settings-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const env = { DB_PATH: join(folder, 'test.sqlite'), OPENAI_MODEL: 'fixture-default', OPENAI_API_KEY: 'private-fixture-key' };
  const fetcher = async () => assert.fail('saving or previewing a preset must avoid external calls');
  const route = '/ops/reply-settings';
  const request = await startApp(t, env, fetcher);
  assert.equal((await request(route)).saved, false);
  await request(route, { replyMode: 'mechanical' }, { Authorization: '' }, 401);
  await request(route, { replyMode: 'mechanical' }, { Origin: 'https://other.example.test' }, 403);
  await request(route, { IG_ALLOW_PUBLISH: true }, undefined, 400);
  await request(route, { openrouterModel: 'https://arbitrary.example.test' }, undefined, 400);
  await request(route, { fixedText: '가'.repeat(136) }, undefined, 400);
  const updated = await request(route, { replyMode: 'mechanical', fixedText: '지금은 가설만 접수합니다.', webSearch: 'tavily' });
  assert.equal(updated.replyMode, 'mechanical');
  assert.deepEqual(updated.available, { openai: true, openrouter: false, tavily: false });
  assert.ok(!JSON.stringify(updated).includes(env.OPENAI_API_KEY));
  const { draft } = await request('/ops/preview', { text: '새로운 주제', search: true });
  assert.equal(draft.text, '지금은 가설만 접수합니다.');
  const restarted = await startApp(t, env, fetcher);
  assert.deepEqual(await restarted(route), updated);
  const reset = await restarted(route, { reset: true });
  assert.equal(reset.saved, false);
  assert.equal(reset.replyMode, 'openai');
  assert.equal(reset.openaiModel, 'fixture-default');
  assert.equal((await restarted('/ops/status')).searchProvider, 'openai');
});

test('preview applies the Instagram search rules even when the operator permits search', async (t) => {
  const improbable = '코알라가 왜 술을 잘 마실까?';
  const ordinary = '코알라와 나무늘보가 느려진 이유를 연구로 설명해 줘.';
  let searches = 0;
  const request = await startApp(t, { TAVILY_API_KEY: 'fixture', IG_ACCOUNT_ID: '300', IG_HANDLE: 'test',
    IG_ACCESS_TOKEN: 'test-token', META_APP_SECRET: 'test-secret', META_VERIFY_TOKEN: 'test-verify' }, async (address, options) => {
    assert.equal(address, 'https://api.tavily.com/search');
    assert.equal(JSON.parse(options.body).query, improbable);
    searches++;
    return Response.json({ results: [{ url: 'https://example.test/', content: 'A useful fact.' }] });
  }, { draftBatch: async ([prompt], notes, { assessResearch = false } = {}) => [{
    text: '답글 예시', sources: [], ...(assessResearch ? { needsResearch: prompt === improbable } : {}),
  }] });
  await request('/ops/reply-settings', { webSearch: 'tavily', searchByDefault: true });
  assert.equal((await request('/ops/preview', { text: improbable })).draft.sources.length, 0);
  await request('/ops/instagram-automation', { mode: 'draft', minutes: 60, search: true, includeSources: true });
  assert.deepEqual((await request('/ops/preview', { text: ordinary, search: true })).draft, { text: '답글 예시', sources: [] });
  assert.equal((await request('/ops/preview', { text: improbable })).draft.sources.length, 1);
  assert.equal((await request('/ops/preview', { text: improbable, search: false })).draft.sources.length, 0);
  assert.equal(searches, 1);
});

test('quota fallback uses the alternate model and search and then a source-free preset', async (t) => {
  let openaiCalls = 0;
  let routerCalls = 0;
  let searches = 0;
  let routerExhausted = false;
  const request = await startApp(t, { OPENAI_API_KEY: 'fixture', TAVILY_API_KEY: 'fixture', REPLY_QUOTA_FALLBACK: 'true',
    REPLY_FIXED_TEXT: '오늘은 가설만 접수할게요.' }, async (address) => {
    assert.equal(address, 'https://api.tavily.com/search');
    searches++;
    return Response.json({ results: [{ url: 'https://example.test/reference', content: 'A verifiable detail.' }] });
  }, { draftBatch: {
    openai: async () => { openaiCalls++; throw new ServiceLimitError('OpenAI', 'credits'); },
    openrouter: async ([prompt], research, { assessResearch = false } = {}) => {
      routerCalls++;
      if (routerExhausted) throw new ServiceLimitError('OpenRouter', 'credits');
      if (assessResearch) return [{ text: prompt, sources: [], needsResearch: true }];
      assert.match(research, /verifiable detail/);
      return [{ text: 'OpenRouter 초안', sources: [] }];
    },
  } });
  const command = { text: '코알라가 왜 술을 잘 마실까?', search: true };
  const first = (await request('/ops/preview', command)).draft;
  assert.equal(first.text, 'OpenRouter 초안');
  assert.equal(first.sources.length, 1);
  routerExhausted = true;
  const second = (await request('/ops/preview', command)).draft;
  assert.deepEqual(second, { text: '오늘은 가설만 접수할게요.', origin: 'mechanical', sources: [] });
  assert.equal((await request('/ops/preview', command)).draft.text, second.text);
  assert.deepEqual([openaiCalls, routerCalls, searches], [1, 3, 1]);
  assert.equal((await request('/ops/reply-settings')).lastFallback.to, 'mechanical');
});

test('search quota can degrade to a draft without research or sources', async (t) => {
  let searches = 0;
  const request = await startApp(t, { OPENAI_API_KEY: 'fixture', REPLY_QUOTA_FALLBACK: 'true' }, async address => {
    assert.equal(address, 'https://api.openai.com/v1/responses');
    searches++;
    return Response.json({ error: { code: 'api_key_spend_limit_exceeded' } }, { status: 429 });
  }, { draftBatch: async ([prompt], research, { assessResearch = false } = {}) => {
    assert.equal(research, undefined);
    return [{ text: `초안 ${prompt}`, sources: [], ...(assessResearch ? { needsResearch: true } : {}) }];
  } });
  assert.deepEqual((await request('/ops/preview', { text: '연구가 필요한 질문', search: false })).draft.sources, []);
  const draft = (await request('/ops/preview', { text: '연구가 필요한 질문', search: true })).draft;
  assert.deepEqual(draft, { text: '초안 연구가 필요한 질문', sources: [] });
  assert.equal(searches, 1);
});

test('the two app limits fall back immediately and can be increased without waiting on the provider cooldown', async (t) => {
  const calls = [];
  const provider = name => async () => { calls.push(name); return [{ text: name, sources: [] }]; };
  const request = await startApp(t, { REPLY_QUOTA_FALLBACK: 'true', REPLY_FIXED_TEXT: '고정 답글' },
    async () => assert.fail('budget-only test contacted a provider'),
    { draftBatch: { openai: provider('openai'), openrouter: provider('openrouter') } });
  const route = '/ops/reply-settings';
  const preview = () => request('/ops/preview', { text: 'fixture', search: false });
  const defaults = await request(route);
  assert.equal(defaults.openaiMonthlyUsd, 10);
  assert.equal(defaults.openrouterMonthlyUsd, 10);
  await request(route, { openaiMonthlyUsd: 1.001 }, undefined, 400);
  await request(route, { openrouterMonthlyUsd: -1 }, undefined, 400);

  await request(route, { openaiMonthlyUsd: 0 });
  assert.equal((await preview()).draft.text, 'openrouter');
  await request(route, { openrouterMonthlyUsd: 0 });
  assert.deepEqual((await preview()).draft, { text: '고정 답글', sources: [], origin: 'mechanical' });
  assert.equal((await request(route)).lastFallback.cause, 'app-budget');
  await request(route, { openaiMonthlyUsd: 10 });
  assert.equal((await preview()).draft.text, 'openai');
  assert.deepEqual(calls, ['openrouter', 'openai']);
});

test('OpenAI searches share the app budget and settle the fee and token usage', async (t) => {
  let searches = 0;
  const request = await startApp(t, { OPENAI_API_KEY: 'fixture', OPENAI_MODEL: 'gpt-6.1-terra',
    REPLY_QUOTA_FALLBACK: 'true' }, async (address) => {
    assert.equal(address, 'https://api.openai.com/v1/responses');
    searches++;
    return Response.json({
      output: [{ type: 'web_search_call' }, { type: 'message', content: [{ type: 'output_text', text: 'Verifiable notes',
        annotations: [{ type: 'url_citation', url: 'https://example.test/reference' }] }] }],
      usage: { input_tokens: 1100, input_tokens_details: { cached_tokens: 100 }, output_tokens: 200 },
    });
  }, { draftBatch: async (_prompts, research, { assessResearch } = {}) => [
    { text: research ? 'Researched.' : 'Plain.', sources: [], ...(assessResearch && { needsResearch: true }) },
  ] });
  const preview = () => request('/ops/preview', { text: 'Can koalas hold their liquor?', search: true });
  const route = '/ops/reply-settings';
  assert.equal((await preview()).draft.sources.length, 1);
  assert.equal((await request(route)).monthlySpend.providers.openai.usedUsd, 0.012005);
  const { rows } = await request('/ops/usage');
  assert.deepEqual(rows.map(({ platform, provider, operation, calls, input, output, usd }) => ({
    platform, provider, operation, calls, input, output, usd,
  })), [{ platform: 'preview', provider: 'openai', operation: 'search', calls: 1, input: 1100, output: 200, usd: 0.012005 }]);
  await request(route, { openaiMonthlyUsd: 0.03 });
  assert.equal((await preview()).draft.sources.length, 0);
  assert.equal(searches, 1);
  assert.equal((await request(route)).lastFallback.cause, 'app-budget');
});
