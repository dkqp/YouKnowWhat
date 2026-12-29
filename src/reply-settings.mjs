import { readFileSync } from 'node:fs';
import { createAgentDrafter } from './agent.mjs';
import { HttpError, ServiceLimitError } from './http.mjs';
import { createReplyBudget, ReplyBudgetError } from './reply-budget.mjs';
import { mechanicalReply, researchReply, tavilyResearchReply } from './replies.mjs';

const modelPatterns = {
  openai: /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/,
  openrouter: /^[~@]?[A-Za-z0-9][A-Za-z0-9_.:/-]{0,159}$/,
};

function searchMode({ replyMode, webSearch }) {
  if (replyMode === 'mechanical') return 'none';
  if (webSearch !== 'auto') return webSearch;
  return replyMode === 'openrouter' ? 'tavily' : 'openai';
}

export function createReplySettings(env, store, fetcher, draftOverride, usage) {
  const defaults = {
    replyMode: env.REPLY_MODE?.trim() || 'openai',
    openaiModel: env.OPENAI_MODEL?.trim() || 'gpt-6-luna',
    openrouterModel: env.OPENROUTER_MODEL?.trim() || '~deepseek/deepseek-flash-latest',
    fixedText: env.REPLY_FIXED_TEXT?.trim().normalize('NFC') || '',
    webSearch: env.WEB_SEARCH_PROVIDER?.trim() || 'auto',
    searchByDefault: false,
    quotaFallback: env.REPLY_QUOTA_FALLBACK === 'true',
    openaiMonthlyUsd: 10,
    openrouterMonthlyUsd: 10,
  };
  const keys = { openai: env.OPENAI_API_KEY?.trim(), openrouter: env.OPENROUTER_API_KEY?.trim(), tavily: env.TAVILY_API_KEY?.trim() };
  if (!keys.tavily && env.TAVILY_API_KEY_FILE) {
    try { keys.tavily = readFileSync(env.TAVILY_API_KEY_FILE, 'utf8').trim(); }
    catch { keys.tavily = ''; }
  }
  const modelQuota = new Map();
  const searchQuota = new Map();
  let lastFallback = null;
  const budget = createReplyBudget(store, provider => (current?.values ?? defaults)[`${provider}MonthlyUsd`], Date.now, usage);

  function withQuotaFallback(primary, providers, alternate, otherwise, fallbackName, quotaUntil) {
    let alternateRetryAt = 0;
    const retryAt = (provider) => Math.max(quotaUntil.get(provider) ?? 0, modelQuota.get(provider) ?? 0);
    return async (...args) => {
      let cause = 'provider-limit';
      if (retryAt(primary) <= Date.now()) {
        try { return await providers[primary](...args); }
        catch (error) {
          if (!(error instanceof ServiceLimitError) || error.kind !== 'credits') throw error;
          if (error instanceof ReplyBudgetError) cause = 'app-budget';
          else quotaUntil.set(primary, error.retryAt);
        }
      }
      if (providers[alternate] && Math.max(alternateRetryAt, retryAt(alternate)) <= Date.now()) {
        try {
          const result = await providers[alternate](...args);
          lastFallback = { from: primary, to: alternate, cause, at: Date.now() };
          return result;
        } catch (error) {
          if (!(error instanceof ReplyBudgetError)) {
            if (error instanceof ServiceLimitError && error.kind === 'credits') quotaUntil.set(alternate, error.retryAt);
            else alternateRetryAt = error instanceof ServiceLimitError ? error.retryAt : Date.now() + 5 * 60000;
          }
        }
      }
      lastFallback = { from: primary, to: fallbackName, cause, at: Date.now() };
      return otherwise(...args);
    };
  }

  function build(values) {
    const { replyMode, openaiModel, openrouterModel, fixedText, webSearch, searchByDefault, quotaFallback } = values;
    if (!['openai', 'openrouter', 'mechanical'].includes(replyMode)) throw new HttpError(400, '답글 모드를 선택해 주세요.');
    if (!['auto', 'openai', 'tavily', 'none'].includes(webSearch)) throw new HttpError(400, '웹 검색 제공자를 선택해 주세요.');
    if (typeof fixedText !== 'string' || [...fixedText].length > 135) throw new HttpError(400, '고정 문구는 135자 이하여야 합니다.');
    if (typeof searchByDefault !== 'boolean') throw new HttpError(400, '웹 검색 기본값을 확인해 주세요.');
    if (typeof quotaFallback !== 'boolean') throw new HttpError(400, '크레딧 소진 시 대체 설정을 확인해 주세요.');
    for (const amount of [values.openaiMonthlyUsd, values.openrouterMonthlyUsd]) {
      if (typeof amount !== 'number' || !/^\d+(?:\.\d{1,2})?$/.test(String(amount)) || amount > 100000) {
        throw new HttpError(400, '월 한도는 0~100,000달러 범위에서 소수점 둘째 자리까지 입력해 주세요.');
      }
    }
    for (const [provider, model] of Object.entries({ openai: openaiModel, openrouter: openrouterModel })) {
      if (typeof model !== 'string' || !modelPatterns[provider].test(model) || model.includes('://')) {
        throw new HttpError(400, `${provider === 'openai' ? 'OpenAI' : 'OpenRouter'} 모델 이름을 확인해 주세요.`);
      }
    }
    const provider = searchMode(values);
    const overrides = typeof draftOverride === 'function' ? { [replyMode]: draftOverride } : draftOverride;
    const drafter = (name, model) => {
      if (overrides?.[name]) return (...args) => { budget.check(name); return overrides[name](...args); };
      return keys[name]
        ? createAgentDrafter({ key: keys[name], model, provider: name, python: env.LITELLM_PYTHON || undefined, budget, fetcher })
        : null;
    };
    const agents = replyMode === 'mechanical' ? {} : { openai: drafter('openai', openaiModel), openrouter: drafter('openrouter', openrouterModel) };
    const agentDraft = agents[replyMode] ?? null;
    const mechanical = async (prompts) => prompts.map(prompt => mechanicalReply(prompt, fixedText));
    const noModel = async (prompts, _research, { assessResearch = false } = {}) => (await mechanical(prompts)).map(draft => ({
      ...draft, sources: [], origin: 'mechanical', ...(assessResearch ? { needsResearch: false } : {}),
    }));
    let draftBatch = replyMode === 'mechanical' ? mechanical : agentDraft;
    const searches = {
      openai: keys.openai && ((prompt) => researchReply(prompt, { key: keys.openai, model: openaiModel, fetcher, budget })),
      tavily: keys.tavily && ((prompt) => {
        usage?.begin('tavily', 'search');
        return tavilyResearchReply(prompt, { key: keys.tavily, fetcher });
      }),
    };
    let search = agentDraft && searches[provider];
    if (agentDraft && quotaFallback) {
      draftBatch = withQuotaFallback(replyMode, agents, replyMode === 'openai' ? 'openrouter' : 'openai', noModel, 'mechanical', modelQuota);
      if (search) search = withQuotaFallback(provider, searches, provider === 'openai' ? 'tavily' : 'openai', () => null, 'no-search', searchQuota);
    }
    return { values, agentDraft, draftBatch, search, searchProvider: search ? provider : null };
  }

  let stored = store.loadReplySettings();
  let current = build({ ...defaults, ...stored });
  function save(body) {
    const reset = body.reset === true;
    if (Object.keys(body).some((key) => reset ? key !== 'reset' : !Object.hasOwn(defaults, key))) {
      throw new HttpError(400, '답글 설정에서 지원하는 값만 보낼 수 있습니다.');
    }
    const changes = Object.fromEntries(Object.entries(body).map(([key, value]) => [key, typeof value === 'string' ? value.trim().normalize('NFC') : value]));
    const next = build(reset ? defaults : { ...current.values, ...changes });
    store.saveReplySettings(reset ? null : next.values);
    current = next;
    stored = reset ? null : next.values;
    return view();
  }

  function view() {
    return {
      ...current.values, saved: stored !== null,
      available: { openai: Boolean(keys.openai), openrouter: Boolean(keys.openrouter), tavily: Boolean(keys.tavily) },
      searchProvider: current.searchProvider,
      lastFallback,
      monthlySpend: budget.view(),
    };
  }

  return { current: () => current, view, save };
}
