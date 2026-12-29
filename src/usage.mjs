import { AsyncLocalStorage } from 'node:async_hooks';
import { HttpError } from './http.mjs';

const offset = 9 * 3600000;
const today = now => new Date(now + offset).toISOString().slice(0, 10);
const micros = 1_000_000;
const unknown = { platform: 'unassigned', account: '' };

export function usageTokens(usage) {
  const input = usage?.input_tokens;
  const output = usage?.output_tokens;
  const cached = usage?.input_tokens_details ? 0 : (usage?.cache_read_input_tokens ?? 0) + (usage?.cache_creation_input_tokens ?? 0);
  return {
    input: Number.isSafeInteger(input) && input >= 0 ? input + cached : 0,
    output: Number.isSafeInteger(output) && output >= 0 ? output : 0,
  };
}

export function createUsage(store, clock = Date.now) {
  const context = new AsyncLocalStorage();
  return {
    run: (source, operation) => context.run(source, operation),
    current: () => context.getStore() ?? unknown,
    begin(provider, operation, model = '', estimate = null, source = context.getStore() ?? unknown, started = clock()) {
      const key = [today(started), source.platform, source.account || '', provider, operation, model];
      store.recordUsage(...key, estimate ?? 0, estimate ?? 0);
      let completed = false;
      return (actual, usage) => {
        if (completed) return;
        const settled = Number.isSafeInteger(actual) && actual >= 0;
        const tokens = usageTokens(usage);
        store.finishUsage(settled ? actual - (estimate ?? 0) : 0, settled ? -(estimate ?? 0) : 0, tokens.input, tokens.output, ...key);
        completed = true;
      };
    },
    view(requested) {
      const now = today(clock()).slice(0, 7);
      const period = requested || now;
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw new HttpError(400, '조회할 월을 확인해 주세요.');
      const rows = store.usageRows(period).map(({ cost, estimated, ...row }) => ({
        ...row, usd: cost / micros, estimatedUsd: estimated / micros,
      }));
      const previous = ['openai', 'openrouter'].map(provider => ({
        provider,
        usd: Math.max(0, store.replySpend(period, provider) -
          rows.filter(row => row.provider === provider).reduce((total, row) => total + Math.round(row.usd * micros), 0)) / micros,
      })).filter(row => row.usd >= 1 / micros);
      return { period, periods: [...new Set([now, ...store.usagePeriods()])], rows, previous, timeZone: 'Asia/Seoul' };
    },
  };
}
