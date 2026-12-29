import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createReplyBudget, ReplyBudgetError } from '../src/reply-budget.mjs';
import { openStore } from '../src/store.mjs';
import { createUsage } from '../src/usage.mjs';

test('monthly usage attributes in-flight and settled spend by connection without relabeling older spend', async () => {
  const store = openStore(':memory:');
  let now = Date.parse('2026-12-31T14:59:59Z');
  const usage = createUsage(store, () => now);
  const budget = createReplyBudget(store, () => 10, () => now, usage);
  store.reserveReplySpend('2026-12', 'openai', 1000, 10_000_000);
  const reply = { platform: 'instagram', account: '100' };
  const chat = { platform: 'xchat', account: '200' };
  const settle = await usage.run(reply, async () => {
    await Promise.resolve();
    return budget.reserve('openai', 3_000, { model: 'gpt-6.1-terra' });
  });
  usage.run(chat, () => budget.reserve('openai', 4_000, { model: 'gpt-6.1-terra' }));
  usage.run({ platform: 'preview', account: '' }, () => usage.begin('tavily', 'search'));
  assert.throws(() => usage.run(reply, () => budget.reserve('openai', 11_000_000)), ReplyBudgetError);
  assert.equal(usage.view().rows.length, 3);

  now += 1000;
  settle(1950, { input_tokens: 100, cache_read_input_tokens: 20, output_tokens: 50 });
  assert.deepEqual(usage.view().rows, []);
  const december = usage.view('2026-12');
  assert.equal(december.period, '2026-12');
  assert.deepEqual(december.previous, [{ provider: 'openai', usd: 0.001 }]);
  assert.deepEqual(december.rows.find(row => row.platform === 'instagram'), {
    platform: 'instagram', account: '100', provider: 'openai', operation: 'draft', model: 'gpt-6.1-terra',
    calls: 1, input: 120, output: 50, usd: 0.00195, estimatedUsd: 0,
  });
  assert.equal(december.rows.find(row => row.platform === 'xchat').estimatedUsd, 0.004);
  assert.equal(december.rows.find(row => row.platform === 'preview').calls, 1);
});
