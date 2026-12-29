import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createAgentDrafter } from '../src/agent.mjs';
import { ServiceLimitError } from '../src/http.mjs';
import { createReplyBudget, ReplyBudgetError } from '../src/reply-budget.mjs';
import { openStore } from '../src/store.mjs';

test('SQLite retains reservations across processes and closes the month at Korean midnight', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ykw-budget-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'app.sqlite');
  let now = Date.parse('2026-12-31T14:59:59Z');
  const first = createReplyBudget(openStore(path), () => 10, () => now);
  const second = createReplyBudget(openStore(path), () => 10, () => now);
  const settle = first.reserve('openai', 6_000_000);
  assert.equal(second.view().providers.openai.usedUsd, 6);
  assert.throws(() => second.reserve('openai', 5_000_000), ReplyBudgetError);
  second.reserve('openrouter', 5_000_000)(1_000_000);
  assert.equal(first.view().providers.openrouter.usedUsd, 1);
  assert.equal(first.view().resetsAt, Date.parse('2026-12-31T15:00:00Z'));

  now += 1000;
  settle(3_000_000);
  assert.equal(second.view().period, '2027-01');
  assert.equal(second.view().providers.openai.usedUsd, 0);
  now -= 1000;
  assert.equal(second.view().providers.openai.usedUsd, 3);
});

test('the real Claude SDK streams metered OpenRouter replies through a local gateway', async () => {
  let calls = 0;
  let limit = 10;
  let upstreamRejection = false;
  const budget = createReplyBudget(openStore(':memory:'), () => limit);
  const draft = createAgentDrafter({ provider: 'openrouter', model: '~deepseek/deepseek-flash-latest', key: 'test-token', budget,
    fetcher: async (address, options) => {
      calls++;
      const url = new URL(address);
      assert.equal(url.origin + url.pathname, 'https://openrouter.ai/api/v1/messages');
      assert.equal(options.headers.Authorization, 'Bearer test-token');
      const body = JSON.parse(options.body);
      assert.equal(body.stream, true);
      assert.ok(body.max_tokens <= 4500);
      if (upstreamRejection) return Response.json({ error: { message: 'Insufficient credits' } }, { status: 402 });
      const frames = [
        { type: 'message_start', message: { id: 'msg_fixture', type: 'message', role: 'assistant', model: body.model,
          content: [], stop_reason: null, usage: { input_tokens: 42, output_tokens: 0 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '{"replies":[{"number":0,"text":"테스트 답글"}]}' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 9, cost: 0.001234 } },
        { type: 'message_stop' },
      ];
      const bytes = Buffer.from(frames.map(frame => `event: ${frame.type}\r\ndata: ${JSON.stringify(frame)}\r\n\r\n`).join(''));
      return new Response(new ReadableStream({ start(controller) {
        for (let i = 0; i < bytes.length; i += 67) controller.enqueue(bytes.subarray(i, i + 67));
        controller.close();
      } }), { headers: { 'Content-Type': 'text/event-stream' } });
    },
  });
  assert.deepEqual(await draft(['fixture']), [{ text: '테스트 답글', sources: [] }]);
  assert.equal(budget.view().providers.openrouter.usedUsd, 0.001234);
  limit = 0.01;
  await assert.rejects(() => draft(['another fixture']), ReplyBudgetError);
  assert.equal(calls, 1);

  limit = 10;
  upstreamRejection = true;
  await assert.rejects(() => draft(['another fixture']), (error) =>
    error instanceof ServiceLimitError && !(error instanceof ReplyBudgetError) && error.kind === 'credits');
  assert.equal(calls, 2);
  assert.equal(budget.view().providers.openrouter.usedUsd, 0.001234);
});

test('the OpenAI bridge is metered from Messages usage and the reservation survives an unknown result', async () => {
  const budget = createReplyBudget(openStore(':memory:'), () => 10);
  let inbound;
  const model = 'gpt-6.1-terra';
  const draft = createAgentDrafter({ provider: 'openai', model, key: 'unused', budget,
    fetcher: async (address, options) => {
      assert.equal(address, 'http://127.0.0.1:12345/v1/messages');
      assert.equal(options.headers.Authorization, 'Bearer local-test-bridge');
      return inbound;
    },
  }, {
    startBridge: async () => ({ url: 'http://127.0.0.1:12345', token: 'local-test-bridge', close() {} }),
    agentQuery: ({ options }) => ({
      close() {},
      async *[Symbol.asyncIterator]() {
        const response = await fetch(`${options.env.ANTHROPIC_BASE_URL}/v1/messages`, {
          method: 'POST', headers: { Authorization: `Bearer ${options.env.ANTHROPIC_AUTH_TOKEN}` },
          body: JSON.stringify({ model, max_tokens: 300, messages: [{ role: 'user', content: 'Test' }] }),
        });
        if (response.ok) yield { type: 'result', subtype: 'success', result: JSON.stringify(await response.json()) };
      },
    }),
  });
  inbound = Response.json({
    replies: [{ number: 0, text: 'Test reply.' }],
    usage: { input_tokens: 100, cache_read_input_tokens: 40, cache_creation_input_tokens: 20, output_tokens: 100 },
  });
  await draft(['fixture']);
  assert.equal(budget.view().providers.openai.usedUsd, 0.000627);
  inbound = Response.json({ error: 'Upstream result unknown' }, { status: 502 });
  await assert.rejects(() => draft(['fixture']), error => error.status === 502);
  assert.ok(budget.view().providers.openai.usedUsd > 0.000627);
});
