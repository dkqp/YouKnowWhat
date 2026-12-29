import { readFileSync } from 'node:fs';
import { createAgentDrafter } from './agent.mjs';
import { HttpError } from './http.mjs';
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

export function createReplySettings(env, store, fetcher, draftOverride) {
  const defaults = {
    replyMode: env.REPLY_MODE?.trim() || 'openai',
    openaiModel: env.OPENAI_MODEL?.trim() || 'gpt-6-luna',
    openrouterModel: env.OPENROUTER_MODEL?.trim() || '~deepseek/deepseek-flash-latest',
    fixedText: env.REPLY_FIXED_TEXT?.trim().normalize('NFC') || '',
    webSearch: env.WEB_SEARCH_PROVIDER?.trim() || 'auto',
    searchByDefault: false,
  };
  const keys = { openai: env.OPENAI_API_KEY?.trim(), openrouter: env.OPENROUTER_API_KEY?.trim(), tavily: env.TAVILY_API_KEY?.trim() };
  if (!keys.tavily && env.TAVILY_API_KEY_FILE) {
    try { keys.tavily = readFileSync(env.TAVILY_API_KEY_FILE, 'utf8').trim(); }
    catch { keys.tavily = ''; }
  }

  function build(values) {
    const { replyMode, openaiModel, openrouterModel, fixedText, webSearch, searchByDefault } = values;
    if (!['openai', 'openrouter', 'mechanical'].includes(replyMode)) throw new HttpError(400, '답글 모드를 선택해 주세요.');
    if (!['auto', 'openai', 'tavily', 'none'].includes(webSearch)) throw new HttpError(400, '웹 검색 제공자를 선택해 주세요.');
    if (typeof fixedText !== 'string' || [...fixedText].length > 135) throw new HttpError(400, '고정 문구는 135자 이하여야 합니다.');
    if (typeof searchByDefault !== 'boolean') throw new HttpError(400, '웹 검색 기본값을 확인해 주세요.');
    for (const [provider, model] of Object.entries({ openai: openaiModel, openrouter: openrouterModel })) {
      if (typeof model !== 'string' || !modelPatterns[provider].test(model) || model.includes('://')) {
        throw new HttpError(400, `${provider === 'openai' ? 'OpenAI' : 'OpenRouter'} 모델 이름을 확인해 주세요.`);
      }
    }
    const model = replyMode === 'openrouter' ? openrouterModel : openaiModel;
    const provider = searchMode(values);
    const agentDraft = replyMode === 'mechanical' ? null : draftOverride ?? (keys[replyMode]
      ? createAgentDrafter({ key: keys[replyMode], model, provider: replyMode, python: env.LITELLM_PYTHON || undefined }) : null);
    const draftBatch = replyMode === 'mechanical' ? async (prompts) => prompts.map(prompt => mechanicalReply(prompt, fixedText)) : agentDraft;
    const search = agentDraft && {
      openai: keys.openai && ((prompt) => researchReply(prompt, { key: keys.openai, model: openaiModel, fetcher })),
      tavily: keys.tavily && ((prompt) => tavilyResearchReply(prompt, { key: keys.tavily, fetcher })),
    }[provider];
    return { values, agentDraft, draftBatch, search, searchProvider: search ? provider : null };
  }

  let stored = store.loadReplySettings();
  let current = build(stored ?? defaults);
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
    };
  }

  return { current: () => current, view, save };
}
