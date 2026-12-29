const get = (selector) => document.querySelector(selector);
const message = get('#message');
const edits = new Map();
const sourceChoices = new Map();
const selected = new Set();
const editors = new Map();
const publishNames = { instagram: 'Instagram', x: 'X' };
let settings;
let replyConfig;
let settingsDirty = false;
let automationDirty = false;
let inboxItems = [];
let savingPublishing = false;

const views = { inbox: '검토함', preview: '미리보기', settings: '답글 설정', accounts: '계정 및 수집' };
function showView() {
  const requested = window.location.hash.slice(1);
  const active = Object.hasOwn(views, requested) ? requested : 'inbox';
  get('#view-title').textContent = views[active];
  for (const panel of document.querySelectorAll('[data-panel]')) panel.hidden = panel.dataset.panel !== active;
  for (const link of document.querySelectorAll('[data-view]')) {
    if (link.dataset.view === active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
}
showView();
window.addEventListener('hashchange', showView);

async function api(path, body) {
  const options = body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  };
  const response = await fetch(path, options);
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '요청을 처리하지 못했습니다.');
  return result;
}

function textNode(tag, value) {
  const node = document.createElement(tag);
  node.textContent = value;
  return node;
}

function sourcesList(list, sources) {
  list.replaceChildren();
  for (const { title, url } of sources) {
    if (!/^https?:\/\//i.test(url)) continue;
    const link = textNode('a', title);
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    const item = document.createElement('li');
    item.append(link);
    list.append(item);
  }
}

async function act(button, callback, lock = [button]) {
  const previous = lock.map((el) => el.disabled);
  for (const el of lock) el.disabled = true;
  message.textContent = '처리 중…';
  try {
    message.textContent = await callback() ?? '';
  } catch (error) {
    message.textContent = error.message;
  } finally {
    for (const [index, el] of lock.entries()) el.disabled = previous[index];
  }
}

async function loadInbox() {
  const { items } = await api('/ops/inbox');
  inboxItems = items;
  renderInbox();
}

const filters = [get('#platform-filter'), get('#status-filter')];
const receivedDate = new Intl.DateTimeFormat('ko-KR', { dateStyle: 'short', timeStyle: 'short' });
for (const filter of filters) filter.addEventListener('change', renderInbox);

function renderInbox() {
  const inbox = get('#inbox-list');
  const [platformFilter, statusFilter] = filters.map((filter) => filter.value);
  const items = inboxItems.filter(({ platform, status }) => (platformFilter === 'all' || platformFilter === platform)
    && (statusFilter === 'all' || statusFilter === status));
  for (const status of ['new', 'ready', 'sent']) {
    get(`#count-${status}`).textContent = inboxItems.filter((item) => item.status === status).length;
  }
  editors.clear();
  inbox.replaceChildren();
  if (items.length === 0) {
    const empty = textNode('p', inboxItems.length ? '선택한 조건에 맞는 기록이 없습니다.' : '아직 받은 멘션이나 테스트 DM이 없습니다.');
    empty.className = 'empty-state';
    inbox.append(empty);
  }
  for (const item of items) {
    const article = document.createElement('article');
    article.className = 'inbox-entry';
    const chatTest = item.platform === 'xchat';
    const sources = item.sources ? JSON.parse(item.sources) : [];
    const state = { new: '수신', ready: '검토 가능', ignored: '호출 문구 없음', sent: chatTest ? 'DM 보냄' : '게시됨',
      review: chatTest ? '발송 결과 확인 필요' : '게시 결과 확인 필요', sending: '처리 중' };
    const platform = { x: 'X', xchat: 'X 테스트 DM', instagram: 'Instagram' }[item.platform];
    const head = document.createElement('div');
    head.className = 'entry-head';
    const badge = textNode('span', state[item.status]);
    badge.className = 'state-pill';
    if (item.status === 'ready' || item.status === 'sent') badge.dataset.tone = 'green';
    if (item.status === 'review') badge.dataset.tone = 'orange';
    const received = textNode('time', receivedDate.format(item.received));
    received.dateTime = new Date(item.received).toISOString();
    head.append(textNode('h3', platform), badge, received);
    article.append(head);
    const context = item.prompt || (item.platform === 'instagram' ? `멘션 ID ${item.comment || item.target}` : '');
    const prompt = textNode('p', context);
    prompt.className = 'entry-prompt';
    article.append(prompt);
    if (item.platform === 'x') {
      const source = textNode('a', 'X 원글 열기');
      source.href = `https://x.com/i/web/status/${item.target}`;
      source.target = '_blank';
      source.rel = 'noopener noreferrer';
      const paragraph = document.createElement('p');
      paragraph.className = 'entry-detail';
      paragraph.append(source);
      article.append(paragraph);
    }
    if (item.posted || item.status === 'review') {
      const detail = textNode('p', item.posted ? `${chatTest ? 'DM' : '게시'} ID ${item.posted}` :
        chatTest ? 'X Chat의 테스트 대화에서 답장 도착 여부를 확인해 주세요.' : '원글에서 게시 결과를 확인해 주세요.');
      detail.className = 'entry-detail';
      article.append(detail);
    }
    const endpoint = `/ops/inbox/${item.id}`;
    const actions = document.createElement('div');
    actions.className = 'controls entry-actions';
    const buttons = [];
    function addButton(label, callback, enabled = true) {
      const button = textNode('button', label);
      button.type = 'button';
      button.disabled = !enabled;
      button.addEventListener('click', () => act(button, callback, buttons));
      buttons.push(button);
      actions.append(button);
      return button;
    }
    if (['new', 'ready'].includes(item.status)) {
      const search = document.createElement('input');
      search.type = 'checkbox';
      search.checked = replyConfig.searchByDefault;
      addButton(item.status === 'new' ? '원문 확인 및 초안 만들기' : '초안 다시 만들기', async () => {
        const { draft, ignored } = await api(`${endpoint}/draft`, { search: !chatTest && settings.search && search.checked });
        edits.delete(item.id);
        await loadInbox();
        if (ignored) return '봇을 먼저 멘션하는 호출 문구가 없어 건너뛰었습니다.';
        return draft ? '초안을 만들었습니다.' : '원문을 불러왔습니다. 답글을 직접 작성할 수 있습니다.';
      });
      if (!chatTest && settings.search) {
        const label = document.createElement('label');
        label.className = 'check-label';
        label.append(search, ' 웹 검색');
        actions.append(label);
      }
    }
    if (item.status === 'ready') {
      const canSend = chatTest ? settings.xChat.sendEnabled : settings.publish[item.platform];
      const editor = document.createElement('textarea');
      editor.setAttribute('aria-label', `${platform} 답글 초안`);
      editor.maxLength = item.platform === 'x' ? 135 : 400;
      editor.value = edits.get(item.id) ?? item.draft ?? '';
      editor.placeholder = chatTest ? '테스트 대화에 보낼 답장을 입력해 주세요.' : '게시할 답글을 입력해 주세요.';
      editor.readOnly = chatTest && !canSend;
      editor.addEventListener('input', () => edits.set(item.id, editor.value));
      article.append(editor);
      let sourceToggle;
      if (item.platform === 'instagram' && canSend && sources.length) {
        sourceToggle = document.createElement('input');
        sourceToggle.type = 'checkbox';
        sourceToggle.checked = sourceChoices.get(item.id) ?? settings.instagramAutomation.includeSources;
        sourceToggle.addEventListener('change', () => sourceChoices.set(item.id, sourceToggle.checked));
        const label = document.createElement('label');
        label.className = 'check-label';
        label.append(sourceToggle, ' 공개 출처 코드 붙이기');
        actions.append(label);
      }
      if (!chatTest && canSend) {
        editors.set(item.id, { editor, sourceToggle });
        const label = document.createElement('label');
        label.className = 'check-label';
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.checked = selected.has(item.id);
        checkbox.addEventListener('change', () => {
          if (checkbox.checked) selected.add(item.id);
          else selected.delete(item.id);
          updateSelection();
        });
        label.append(checkbox, ' 모아서 게시할 답글에 포함');
        actions.append(label);
      }
      if (chatTest && !canSend) {
        const detail = textNode('p', '이 DM 테스트는 초안 검토까지 가능합니다.');
        detail.className = 'entry-detail';
        article.append(detail);
      } else {
        addButton(chatTest ? 'DM 답장 보내기' : '답글 게시', async () => {
          let error;
          try { await api(`${endpoint}/publish`, { text: editor.value, includeSources: sourceToggle?.checked ?? false }); }
          catch (result) { error = result; }
          if (!error) { edits.delete(item.id); sourceChoices.delete(item.id); }
          await loadInbox();
          if (error) throw error;
          return chatTest ? '테스트 대화에 DM 답장을 보냈습니다.' : '답글이 게시됐습니다.';
        }, canSend);
      }
    } else if (item.draft) {
      const draft = textNode('p', item.draft);
      draft.className = 'entry-prompt';
      article.append(draft);
    }
    if (sources.length) {
      const list = document.createElement('ul');
      list.className = 'sources';
      sourcesList(list, sources);
      article.append(list);
    }
    if (item.status === 'sent' && item.source_code) {
      const link = textNode('a', `공개 출처 ${item.source_code}`);
      const url = new URL('/sources', get('.public-link').href);
      url.searchParams.set('code', item.source_code);
      link.href = url.href;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      const detail = document.createElement('p');
      detail.className = 'entry-detail';
      detail.append(link);
      article.append(detail);
    }
    addButton('기록 삭제', async () => {
      if (!window.confirm('검토함에서 이 원문과 초안을 삭제할까요?')) return '';
      await api(`${endpoint}/delete`, {});
      edits.delete(item.id);
      sourceChoices.delete(item.id);
      await loadInbox();
      return '앱에 저장된 원문과 초안을 지웠습니다.';
    }, item.status !== 'sending').className = 'delete-button';
    article.append(actions);
    inbox.append(article);
  }
  for (const id of selected) if (!editors.has(id)) selected.delete(id);
  updateSelection();
}

const postSelected = get('#publish-selected');
let publishingBatch = false;
function updateSelection() {
  get('#batch-controls').hidden = editors.size === 0;
  postSelected.disabled = publishingBatch || selected.size === 0;
  get('#selected-count').textContent = `선택 ${selected.size}건`;
}

postSelected.addEventListener('click', async () => {
  if (publishingBatch || !selected.size) return;
  const batch = [...selected].map((id) => {
    const { editor, sourceToggle } = editors.get(id);
    return { id, text: editor.value, includeSources: sourceToggle?.checked ?? false };
  });
  publishingBatch = true;
  get('.inbox-items').disabled = true;
  for (const filter of filters) filter.disabled = true;
  updateSelection();
  message.textContent = `${batch.length}건 게시 중…`;
  let sent = 0;
  const errors = new Set();
  try {
    for (const { id, text, includeSources } of batch) {
      try {
        await api(`/ops/inbox/${id}/publish`, { text, includeSources });
        edits.delete(id);
        sourceChoices.delete(id);
        selected.delete(id);
        sent++;
      } catch (error) {
        errors.add(error.message);
      }
    }
    await loadInbox();
  } catch (error) {
    errors.add(error.message);
  } finally {
    publishingBatch = false;
    get('.inbox-items').disabled = false;
    for (const filter of filters) filter.disabled = false;
    updateSelection();
    message.textContent = `${batch.length}건 중 ${sent}건 게시했습니다. ${[...errors].join(' ')}`.trim();
  }
});

const connect = get('#connect-x');
connect.addEventListener('click', () => act(connect, async () => {
  const result = await api('/ops/x/connect', {});
  window.location.assign(result.url);
}));
const poll = get('#poll-x');
poll.addEventListener('click', () => act(poll, async () => {
  const { baseline, count, more } = await api('/ops/x/poll', {});
  await loadInbox();
  if (baseline) return '조회 기준을 설정했습니다. 이제 새 테스트 멘션을 작성한 뒤 다시 가져와 주세요.';
  return `${count}건을 추가했습니다.${more ? ' 다음 페이지가 남아 있습니다.' : ''}`;
}));
const reload = get('#reload');
reload.addEventListener('click', () => act(reload, refresh));
const pollChat = get('#poll-x-chat');
pollChat.addEventListener('click', () => act(pollChat, async () => {
  const { count, drafts } = await api('/ops/x/chat/poll', {});
  await loadInbox();
  return `테스트 DM ${count}건을 추가하고 초안 ${drafts}건을 만들었습니다.`;
}));
const runCollection = get('#run-collection');
runCollection.addEventListener('click', () => act(runCollection, async () => {
  const result = await api('/ops/collection/run', {});
  await refresh();
  return collectionSummary(result);
}));

for (const example of document.querySelectorAll('[data-prompt]')) {
  example.addEventListener('click', () => {
    get('#prompt').value = example.dataset.prompt;
    get('#prompt').focus();
  });
}

get('#preview-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const button = get('#make-preview');
  void act(button, async () => {
    const { draft } = await api('/ops/preview', { text: get('#prompt').value, search: get('#search').checked });
    get('#preview-reply').textContent = draft?.text ?? '모델을 연결하면 새 질문이나 주장으로 답글을 만들 수 있습니다.';
    sourcesList(get('#preview-sources'), draft?.sources ?? []);
  });
});

function collectionSummary(result) {
  if (!result) return '';
  const x = result.baseline ? 'X 조회 기준을 설정했습니다.' : `X 멘션 ${result.x}건을 추가했습니다.`;
  const auto = result.instagramPublished ? `Instagram 답글 ${result.instagramPublished}건을 자동 게시했습니다.` : '';
  return [x, `초안 ${result.drafts}건을 만들었습니다.`, auto, result.more ? 'X 조회가 다음 실행에서 이어집니다.' : '', ...result.errors].filter(Boolean).join(' ');
}

function renderPublishing() {
  const enabled = Object.keys(publishNames).filter((platform) => settings.publish[platform]);
  setBadge('#publish-status', enabled.length ? `게시 허용 · ${enabled.map((platform) => publishNames[platform]).join(', ')}` : '공개 게시 꺼짐', enabled.length ? 'green' : 'neutral');
  for (const platform of Object.keys(publishNames)) {
    const toggle = get(`#publish-${platform}`);
    const allowed = settings.publishControls[platform];
    toggle.checked = settings.publish[platform];
    toggle.disabled = savingPublishing || !allowed;
    setBadge(`#publish-state-${platform}`, toggle.checked ? '켜짐' : '꺼짐', toggle.checked ? 'green' : 'neutral');
    const note = get(`#publish-note-${platform}`);
    note.hidden = allowed;
    note.textContent = allowed ? '' : '서버에서 게시 권한을 먼저 열어야 합니다.';
  }
}

for (const [platform, name] of Object.entries(publishNames)) {
  get(`#publish-${platform}`).addEventListener('change', async (event) => {
    const enabled = event.currentTarget.checked;
    savingPublishing = true;
    for (const id of Object.keys(publishNames)) get(`#publish-${id}`).disabled = true;
    message.textContent = '게시 설정 저장 중…';
    try {
      await api('/ops/publishing', { platform, enabled });
      await refresh();
      message.textContent = `${name} 공개 게시를 ${enabled ? '켰습니다.' : '껐습니다.'}`;
    } catch (error) {
      message.textContent = error.message;
    } finally {
      savingPublishing = false;
      renderPublishing();
    }
  });
}

async function refresh() {
  const previous = settings;
  [settings, replyConfig] = await Promise.all([api('/ops/status'), api('/ops/reply-settings')]);
  if (!settingsDirty) fillSettings();
  const modelProvider = settings.replyMode === 'openrouter' ? 'OpenRouter' : 'OpenAI API';
  const replyStatus = settings.replyMode === 'mechanical' ? '고정 답변' : settings.model
    ? `${modelProvider} · ${settings.replyMode === 'openrouter' ? replyConfig.openrouterModel : replyConfig.openaiModel}`
    : `${modelProvider} 키 미설정 · 저장된 예시만 사용`;
  get('#preview-provider').textContent = replyStatus;
  renderPublishing();
  renderInstagramAutomation(replyStatus);
  get('#ig-status').textContent = settings.instagram ? '수신 설정 완료' : '연결 전';
  setBadge('#ig-auto-status', `자동 게시 ${settings.instagramAuto.enabled ? '켜짐' : '꺼짐'}`, settings.instagramAuto.enabled ? 'green' : 'neutral');
  get('#x-status').textContent = settings.x.account ? `@${settings.x.account} 연결됨` :
    settings.x.accountIdConfigured ? '연결 전' : '공개 답글용 일반 계정 설정 필요';
  connect.disabled = !settings.x.configured;
  poll.disabled = !settings.x.account;
  get('#chat-account').hidden = !settings.xChat.configured;
  get('#chat-status').textContent = settings.xChat.pinConfigured ? '테스트 대화 설정 완료' : '테스트 PIN 설정 필요';
  pollChat.disabled = !settings.xChat.pinConfigured;
  get('#make-preview').disabled = false;
  const search = get('#search');
  search.disabled = !settings.search;
  if (!settings.search || previous?.instagramAutomation.search !== settings.instagramAutomation.search || previous?.searchProvider !== settings.searchProvider) {
    search.checked = settings.search && settings.instagramAutomation.search;
  }
  const { minutes, running, last } = settings.collection;
  runCollection.disabled = !minutes || running;
  get('#collection-status').textContent = minutes ? `${minutes}분 간격 · 실행당 초안 최대 ${settings.collection.limit}건` : '예약 수집 꺼짐';
  get('#collection-last').textContent = running ? '수집 중…' : last ? `최근 실행 ${receivedDate.format(Date.parse(last.finishedAt))}. ${collectionSummary(last)}` : '';
  await loadInbox();
}

function setBadge(selector, label, tone) {
  const badge = get(selector);
  badge.textContent = label;
  badge.dataset.tone = tone;
}

const replyForm = get('#reply-settings');
const mode = get('#reply-mode');
const webSearch = get('#web-search');
const defaultSearch = get('#search-default');
const reset = get('#reset-settings');

const automationForm = get('#ig-automation-form');
const automationMode = get('#ig-automation-mode');
const automationMinutes = get('#ig-automation-minutes');
const automationSearch = get('#ig-automation-search');
const automationSources = get('#ig-automation-sources');

function updateAutomationFields() {
  const currentMode = automationMode.value;
  const manual = currentMode === 'manual';
  automationMinutes.disabled = manual;
  automationSearch.disabled = manual;
  const canPublish = settings.publish.instagram && !settings.instagramAuto.testConfigured;
  automationMode.querySelector('option[value="publish"]').disabled = !canPublish && currentMode !== 'publish';
  let note = '';
  if (currentMode === 'publish') {
    note = canPublish ? '자동 게시를 켠 뒤 들어온 새 댓글 멘션에 답글을 답니다.' : 'Instagram 공개 게시가 꺼져 자동 발송이 중지돼 있습니다.';
  } else if (currentMode === 'draft') note = '초안을 검토함에 넣으면 운영자가 게시할 수 있습니다.';
  else if (!settings.publish.instagram) note = '자동 게시 방식을 선택하려면 Instagram 공개 게시를 먼저 켜 주세요.';
  if (!manual && automationSearch.checked && !settings.search) note += ' 답글 설정에서 이용 가능한 웹 검색 제공자를 선택해 주세요.';
  get('#ig-automation-note').textContent = note.trim();
}

function renderInstagramAutomation(model) {
  const current = settings.instagramAutomation;
  if (!automationDirty) {
    automationMode.value = current.mode;
    automationMinutes.value = current.minutes;
    automationSearch.checked = current.search;
    automationSources.checked = current.includeSources;
  }
  get('#ig-automation-fields').disabled = false;
  const state = settings.instagramAuto.enabled ? '자동 게시 켜짐' :
    current.collection.minutes ? '자동 초안 켜짐' : '자동화 꺼짐';
  get('#ig-automation-summary').textContent = `${state} · ${model}`;
  const last = current.collection.last;
  get('#ig-automation-last').textContent = last
    ? `최근 실행 ${receivedDate.format(Date.parse(last.finishedAt))} · 초안 ${last.drafts}건 · 게시 ${last.instagramPublished}건 ${last.errors.join(' ')}`.trim() : '';
  updateAutomationFields();
}

automationForm.addEventListener('input', () => {
  automationDirty = true;
  updateAutomationFields();
});
automationForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const fields = get('#ig-automation-fields');
  const values = { mode: automationMode.value, minutes: Number(automationMinutes.value),
    search: automationSearch.checked, includeSources: automationSources.checked };
  fields.disabled = true;
  message.textContent = 'Instagram 설정 저장 중…';
  try {
    await api('/ops/instagram-automation', values);
    automationDirty = false;
    await refresh();
    message.textContent = 'Instagram 설정을 저장했습니다.';
  } catch (error) {
    message.textContent = error.message;
  } finally {
    fields.disabled = false;
  }
});

function updateSettingsFields() {
  const selectedMode = mode.value;
  get('#openai-field').hidden = selectedMode !== 'openai';
  get('#openrouter-field').hidden = selectedMode !== 'openrouter';
  get('#fixed-field').hidden = selectedMode !== 'mechanical';
  get('#openai-model').disabled = selectedMode !== 'openai';
  get('#openrouter-model').disabled = selectedMode !== 'openrouter';
  get('#web-search-fields').hidden = selectedMode === 'mechanical';
  const provider = webSearch.value === 'auto' ? selectedMode === 'openrouter' ? 'tavily' : 'openai' : webSearch.value;
  defaultSearch.disabled = selectedMode === 'mechanical' || provider === 'none';
  const missingModel = selectedMode !== 'mechanical' && !replyConfig.available[selectedMode];
  const missingSearch = selectedMode !== 'mechanical' && provider !== 'none' && !replyConfig.available[provider];
  get('#settings-note').textContent = missingModel ? '선택한 모델의 API 키가 필요합니다. 연결될 때까지 저장된 예시를 사용할 수 있습니다.' :
    missingSearch ? '선택한 검색 제공자의 키가 필요합니다.' : '';
}

function fillSettings() {
  for (const field of ['replyMode', 'openaiModel', 'openrouterModel', 'fixedText', 'webSearch']) {
    replyForm.elements[field].value = replyConfig[field];
  }
  defaultSearch.checked = replyConfig.searchByDefault;
  get('#settings-fields').disabled = false;
  reset.disabled = !replyConfig.saved;
  get('#settings-origin').hidden = false;
  setBadge('#settings-origin', replyConfig.saved ? '저장된 설정' : '서버 기본값', replyConfig.saved ? 'green' : 'neutral');
  for (const provider of ['openai', 'openrouter', 'tavily']) {
    const status = get(`#key-${provider}`);
    status.className = 'state-pill';
    setBadge(`#key-${provider}`, replyConfig.available[provider] ? '키 설정됨' : '키 필요', replyConfig.available[provider] ? 'green' : 'orange');
  }
  updateSettingsFields();
}

replyForm.addEventListener('input', () => {
  settingsDirty = true;
  updateSettingsFields();
});
replyForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const values = Object.fromEntries(new FormData(replyForm));
  values.searchByDefault = defaultSearch.checked;
  void applySettings(values);
});
reset.addEventListener('click', () => void applySettings({ reset: true }));

async function applySettings(values) {
  const fields = get('#settings-fields');
  fields.disabled = true;
  message.textContent = '설정 저장 중…';
  try {
    await api('/ops/reply-settings', values);
    settingsDirty = false;
    await refresh();
    message.textContent = values.reset ? '서버 기본값을 복원했습니다.' : '답글 설정을 저장했습니다.';
  } catch (error) {
    message.textContent = error.message;
  } finally {
    fields.disabled = false;
  }
}

try {
  await refresh();
} catch (error) {
  message.textContent = error.message;
}
