import { ServiceLimitError } from './http.mjs';

const micros = 1_000_000;
const kst = 9 * 60 * 60 * 1000;
const providerLabels = { openai: 'OpenAI', openrouter: 'OpenRouter' };

// Standard rates in USD per million tokens. Each tuple is input, output, cache read and cache write.
// https://developers.openai.com/api/docs/pricing
const openAiRates = {
  'gpt-6-luna': [[0.10, 0.50, 0.01, 0.125], [0.20, 0.75, 0.02, 0.25]],
  'gpt-6.1-terra': [[1, 5, 0.05, 1.25], [2, 7.5, 0.10, 2.50]],
  'gpt-6.2-sol': [[2, 10, 0.10, 2.50], [4, 15, 0.20, 5]],
  'gpt-6.3-astra': [[8, 40, 0.40, 10], [16, 60, 0.80, 20]],
};
const tokenCount = (value) => Number.isSafeInteger(value) && value >= 0;
const toMicros = (usd) => Math.ceil(Number(usd) * micros);

function ratesFor(model) {
  const family = model?.replace(/-\d{4}-\d{2}-\d{2}$/, '');
  return Object.hasOwn(openAiRates, family) ? openAiRates[family] : undefined;
}

export function estimatedReplyMicros(provider, model, inputBytes, maxOutput, searchCalls = 0) {
  const input = inputBytes + (searchCalls ? 20_000 : 1024);
  const [inputRate, outputRate, , writeRate] = (provider === 'openai' && ratesFor(model)?.[Number(input > 272_000)])
    || [15, 75, 0, 20];
  return Math.ceil(input * Math.max(inputRate, writeRate) + maxOutput * outputRate + searchCalls * 10_000);
}

export function openAIReplyMicros(model, usage, searchCalls = 0) {
  if (!usage || !tokenCount(usage.input_tokens) || !tokenCount(usage.output_tokens)) return undefined;
  const read = usage.input_tokens_details?.cached_tokens ?? usage.cache_read_input_tokens ?? 0;
  const write = usage.input_tokens_details?.cache_write_tokens ?? usage.cache_creation_input_tokens ?? 0;
  // Responses includes cached tokens in input_tokens. The Messages format reports them separately.
  const total = usage.input_tokens_details ? usage.input_tokens : usage.input_tokens + read + write;
  const rate = ratesFor(model)?.[Number(total > 272_000)];
  if (!rate || !tokenCount(read) || !tokenCount(write) || total < read + write) return undefined;
  return Math.ceil((total - read - write) * rate[0] + usage.output_tokens * rate[1] + read * rate[2] + write * rate[3] + searchCalls * 10_000);
}

export function routerReplyMicros(usage) {
  const usd = usage?.cost;
  return typeof usd === 'number' && Number.isFinite(usd) && usd >= 0 ? toMicros(usd) : undefined;
}

function billingMonth(now) {
  const local = new Date(now + kst);
  return { period: local.toISOString().slice(0, 7), resetsAt: Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + 1, 1) - kst };
}

export class ReplyBudgetError extends ServiceLimitError {
  constructor(provider, resetsAt) {
    super(providerLabels[provider], 'credits', resetsAt);
    this.message = `${providerLabels[provider]}의 YouKnowWhat 월 한도에 도달했거나 남은 예산이 이번 호출의 예상 비용보다 적습니다.`;
  }
}

export function createReplyBudget(store, limitFor, clock = Date.now, usage) {
  function reserve(provider, estimate, detail = {}) {
    const started = clock();
    const { period, resetsAt } = billingMonth(started);
    const limit = Math.round(limitFor(provider) * micros);
    const begin = () => {
      if (estimate > limit || !store.reserveReplySpend(period, provider, estimate, limit)) {
        throw new ReplyBudgetError(provider, resetsAt);
      }
      return usage?.begin(provider, detail.operation || 'draft', detail.model, estimate, detail.source, started);
    };
    const record = usage ? store.withUsageTransaction(begin) : begin();
    let settled = false;
    return (actual, tokens) => {
      if (settled) return;
      const finish = () => {
        if (Number.isSafeInteger(actual) && actual >= 0) store.adjustReplySpend(period, provider, actual - estimate);
        record?.(actual, tokens);
      };
      if (record) store.withUsageTransaction(finish);
      else finish();
      settled = true;
    };
  }

  return {
    reserve,
    context: () => usage?.current(),
    check(provider) {
      const { period, resetsAt } = billingMonth(clock());
      if (store.replySpend(period, provider) >= Math.round(limitFor(provider) * micros)) throw new ReplyBudgetError(provider, resetsAt);
    },
    view() {
      const { period, resetsAt } = billingMonth(clock());
      const providers = Object.fromEntries(Object.keys(providerLabels).map(provider => {
        const used = store.replySpend(period, provider);
        const limit = Math.round(limitFor(provider) * micros);
        return [provider, { usedUsd: used / micros, remainingUsd: Math.max(0, limit - used) / micros, reached: used >= limit }];
      }));
      return { period, resetsAt, providers };
    },
  };
}
