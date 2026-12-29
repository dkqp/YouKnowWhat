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

const views = { inbox: '검토함', preview: '미리보기', settings: '답글 설정', accounts: '계정 및 수집', usage: 'API 사용량', security: '관리자 계정' };
const connectionTabs = [...document.querySelectorAll('[data-connection]')];
let activeConnection = 'instagram';
function showView() {
  const [requested, connection] = window.location.hash.slice(1).split('/');
  const active = Object.hasOwn(views, requested) ? requested : 'inbox';
  get('#view-title').textContent = views[active];
  for (const panel of document.querySelectorAll('[data-panel]')) panel.hidden = panel.dataset.panel !== active;
  for (const link of document.querySelectorAll('[data-view]')) {
    if (link.dataset.view === active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  if (active !== 'accounts') return;
  if (connectionTabs.some(tab => tab.dataset.connection === connection)) activeConnection = connection;
  for (const tab of connectionTabs) {
    const selected = tab.dataset.connection === activeConnection;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    get(`#${tab.getAttribute('aria-controls')}`).hidden = !selected;
  }
}
showView();
window.addEventListener('hashchange', () => {
  showView();
  if (window.location.hash === '#usage') {
    void loadUsage().catch(error => { message.textContent = error.message; });
  }
  if (window.location.hash === '#security') {
    void loadAdmin().catch(error => { message.textContent = error.message; });
  }
  if (window.location.hash === '#settings') {
    void api('/ops/reply-settings').then(renderSpend).catch(error => { message.textContent = error.message; });
  }
});
for (const [index, tab] of connectionTabs.entries()) {
  tab.addEventListener('click', () => { window.location.hash = `accounts/${tab.dataset.connection}`; });
  tab.addEventListener('keydown', (event) => {
    const count = connectionTabs.length;
    const next = { ArrowLeft: (index + count - 1) % count, ArrowRight: (index + 1) % count, Home: 0, End: count - 1 }[event.key];
    if (!Number.isInteger(next)) return;
    event.preventDefault();
    connectionTabs[next].click();
    connectionTabs[next].focus();
  });
}

async function api(path, body) {
  const options = body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  };
  const response = await fetch(path, options);
  const result = await response.json();
  if (response.status === 401 && path.startsWith('/ops/') && body === undefined) window.location.assign('/admin/login');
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
    if (item.publish_error) {
      const detail = textNode('p', item.publish_error === 'credits'
        ? '게시가 보류됐습니다. API 크레딧을 확인한 뒤 다시 보낼 수 있습니다.'
        : 'API 요청 제한으로 게시가 보류됐습니다. 제한이 풀리면 다시 보낼 수 있습니다.');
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
  window.location.assign(result.operatorUrl ?? result.url);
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
  await refresh();
  return `테스트 DM ${count}건을 추가하고 초안 ${drafts}건을 만들었습니다.`;
}));
const runX = get('#run-x-collection');
runX.addEventListener('click', () => act(runX, async () => {
  const result = await api('/ops/x/collection/run', {});
  await refresh();
  return collectionSummary(result);
}));
const runInstagram = get('#run-ig-collection');
runInstagram.addEventListener('click', () => act(runInstagram, async () => {
  const result = await api('/ops/instagram/collection/run', {});
  await refresh();
  return `Instagram 초안 ${result.drafts}건을 만들었습니다. ${result.errors.join(' ')}`.trim();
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
  const published = result.xPublished ? `X 답글 ${result.xPublished}건을 자동 게시했습니다.` :
    result.instagramPublished ? `Instagram 답글 ${result.instagramPublished}건을 자동 게시했습니다.` : '';
  return [x, `초안 ${result.drafts}건을 만들었습니다.`, published, result.more ? 'X 조회가 다음 실행에서 이어집니다.' : '', ...result.errors].filter(Boolean).join(' ');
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
  renderSpend(replyConfig);
  const modelProvider = settings.replyMode === 'openrouter' ? 'OpenRouter' : 'OpenAI API';
  const replyStatus = settings.replyMode === 'mechanical' ? '고정 답변' : settings.model
    ? `${modelProvider} · ${settings.replyMode === 'openrouter' ? replyConfig.openrouterModel : replyConfig.openaiModel}`
    : `${modelProvider} 키 미설정 · 저장된 예시만 사용`;
  get('#preview-provider').textContent = replyStatus;
  renderPublishing();
  renderInstagramAutomation();
  for (const control of connectionForms) control.render();
  const connectedChat = settings.xChat.configured && settings.xChat.pinConfigured;
  setConnectionState('instagram', settings.instagram, '설정 필요');
  setConnectionState('x', Boolean(settings.x.account), settings.x.configured ? '승인 대기' : '설정 필요');
  setConnectionState('xchat', connectedChat, '설정 필요');
  for (const [platform, limits] of Object.entries(settings.socialLimits)) {
    const note = get(`#connection-limit-${platform}`);
    const operations = Object.entries(limits).map(([operation, limit]) => {
      const type = operation === 'read' ? '읽기' : '게시';
      const reason = limit.kind === 'credits' ? '크레딧 부족' : '요청 제한';
      return `${type} ${reason} · ${receivedDate.format(limit.retryAt)} 이후 다음 예약 요청`;
    });
    note.textContent = [...new Set(operations)].join(' / ');
    note.hidden = !operations.length;
  }
  get('#ig-status').textContent = settings.instagram ? `@${settings.instagramHandle} · 멘션 수신 중` : '서버에서 계정을 연결해 주세요.';
  const igSchedule = settings.instagramAutomation.collection;
  const igMode = settings.instagramAuto.enabled ? '자동 게시' : igSchedule.minutes ? '자동 초안' : '수동 검토';
  setBadge('#ig-auto-status', igMode, settings.instagramAuto.enabled ? 'green' : 'neutral');
  get('#x-status').textContent = settings.x.account ? `@${settings.x.account} 연결됨` :
    settings.x.accountIdConfigured ? '연결 전' : '공개 답글용 일반 계정 설정 필요';
  connect.disabled = !settings.x.configured;
  connect.textContent = settings.x.account ? '다시 연결' : 'X 연결';
  poll.disabled = !settings.x.account;
  runX.disabled = !settings.x.account || settings.xAutomation.collection.running;
  runInstagram.disabled = !settings.instagram || igSchedule.running;
  get('#chat-status').textContent = connectedChat ? '지정된 테스트 대화 연결됨' : '서버에서 봇 토큰, PIN과 테스트 발신자를 설정해 주세요.';
  pollChat.disabled = !connectedChat || settings.xChat.automation.running;
  get('#make-preview').disabled = false;
  const search = get('#search');
  search.disabled = !settings.search;
  if (!settings.search || previous?.instagramAutomation.search !== settings.instagramAutomation.search || previous?.searchProvider !== settings.searchProvider) {
    search.checked = settings.search && settings.instagramAutomation.search;
  }
  await loadInbox();
  if (window.location.hash === '#usage') await loadUsage();
  if (window.location.hash === '#security') await loadAdmin();
}

function setBadge(selector, label, tone) {
  const badge = get(selector);
  badge.textContent = label;
  badge.dataset.tone = tone;
}

function setConnectionState(platform, connected, pending) {
  setBadge(`#connection-state-${platform}`, connected ? '연결됨' : pending, connected ? 'green' : 'neutral');
}

const replyForm = get('#reply-settings');
const mode = get('#reply-mode');
const webSearch = get('#web-search');
const defaultSearch = get('#search-default');
const quotaFallback = get('#quota-fallback');
const reset = get('#reset-settings');
const budgetFields = get('#budget-fields');
const spendUsd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 4 });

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

function renderInstagramAutomation() {
  const current = settings.instagramAutomation;
  if (!automationDirty) {
    automationMode.value = current.mode;
    automationMinutes.value = current.minutes;
    automationSearch.checked = current.search;
    automationSources.checked = current.includeSources;
  }
  get('#ig-automation-fields').disabled = !settings.instagram;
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
    fields.disabled = !settings.instagram;
  }
});

const connectionForms = [
  { id: 'x', name: 'X', route: '/ops/x-automation', option: 'search', current: () => settings.xAutomation,
    ready: () => settings.x.configured, available: () => settings.search, autoAllowed: () => settings.xAutomation.autoAllowed,
    note: () => !settings.xAutomation.autoBasis ? '서버에서 X 자동 공개 답글을 허용해 주세요.' :
      settings.xAutomation.autoAllowed ? '자동 공개 답글은 새 공개 멘션에만 게시합니다.' : 'X 계정을 연결하고 공개 게시를 허용해 주세요.',
    recent: (value) => value.collection.running ? '수집 중…' : value.collection.last && collectionSummary(value.collection.last) },
  { id: 'xchat', name: 'X DM', route: '/ops/x-chat-automation', option: 'sendEnabled', current: () => settings.xChat.automation,
    ready: () => settings.xChat.configured && settings.xChat.pinConfigured, available: () => settings.xChat.sendAllowed,
    autoAllowed: (toggle) => settings.xChat.autoApproved && settings.xChat.sendAllowed && toggle,
    note: (toggle) => !settings.xChat.autoApproved ? '자동 DM 답장은 승인된 테스트 대화에서 사용할 수 있습니다.' :
      toggle ? 'YouKnowWhat 테스트:로 시작하는 새 테스트 DM에만 자동으로 답장합니다.' : '자동 DM 답장을 사용하려면 테스트 대화 답장을 허용해 주세요.',
    recent: (value) => value.running ? '수집 중…' : value.last && (value.last.error ||
      `최근 수집 · DM ${value.last.count}건 · 초안 ${value.last.drafts}건${value.last.sent ? ` · 자동 발송 ${value.last.sent}건` : ''}`) },
].map(({ id, name, route, option, current, ready, available, autoAllowed, note, recent }) => {
  const form = get(`#${id}-automation-form`);
  const fields = form.querySelector('fieldset');
  const mode = form.elements.namedItem('mode');
  const minutes = form.elements.namedItem('minutes');
  const toggle = form.elements.namedItem(option);
  let dirty = false;
  let saving = false;
  function render() {
    const value = current();
    if (!dirty) {
      mode.value = value.mode;
      minutes.value = value.minutes;
      toggle.checked = value[option];
    }
    fields.disabled = saving || !ready();
    minutes.disabled = mode.value === 'manual';
    toggle.disabled = !available();
    mode.querySelector('option[value="publish"]').disabled = !autoAllowed(toggle.checked) && mode.value !== 'publish';
    get(`#${id}-automation-note`).textContent = note(toggle.checked);
    get(`#${id}-automation-last`).textContent = recent(value) || '';
  }
  form.addEventListener('input', () => { dirty = true; render(); });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    saving = true;
    render();
    message.textContent = `${name} 설정 저장 중…`;
    try {
      const interval = mode.value === 'manual' ? current().minutes : Number(minutes.value);
      await api(route, { mode: mode.value, minutes: interval, [option]: toggle.checked && available() });
      dirty = false;
      await refresh();
      message.textContent = `${name} 설정을 저장했습니다.`;
    } catch (error) {
      message.textContent = error.message;
    } finally {
      saving = false;
      render();
    }
  });
  return { render };
});

function updateSettingsFields() {
  const selectedMode = mode.value;
  get('#openai-field').hidden = selectedMode !== 'openai';
  get('#openrouter-field').hidden = selectedMode !== 'openrouter';
  get('#fixed-field').hidden = selectedMode !== 'mechanical' && !quotaFallback.checked;
  get('#quota-fallback-fields').hidden = selectedMode === 'mechanical';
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

function renderSpend(config) {
  const { period, providers } = config.monthlySpend;
  const badge = get('#budget-period');
  badge.textContent = period;
  badge.hidden = false;
  for (const [provider, { usedUsd, remainingUsd, reached }] of Object.entries(providers)) {
    const limit = config[`${provider}MonthlyUsd`];
    get(`#budget-${provider}-meter`).value = limit ? Math.min(1, usedUsd / limit) : 0;
    get(`#budget-${provider}-usage`).textContent = `${spendUsd.format(usedUsd)} 사용 · ${spendUsd.format(remainingUsd)} 남음`;
    get(`#budget-${provider}-state`).hidden = !reached;
    setBadge(`#budget-${provider}-state`, limit ? '한도 도달' : '호출 중지', 'orange');
  }
}

function fillSettings() {
  for (const field of ['replyMode', 'openaiModel', 'openrouterModel', 'fixedText', 'webSearch', 'openaiMonthlyUsd', 'openrouterMonthlyUsd']) {
    replyForm.elements[field].value = replyConfig[field];
  }
  defaultSearch.checked = replyConfig.searchByDefault;
  quotaFallback.checked = replyConfig.quotaFallback;
  const fallback = replyConfig.lastFallback;
  const names = { openai: 'OpenAI', openrouter: 'OpenRouter', tavily: 'Tavily', mechanical: '고정 문구', 'no-search': '검색 없이 초안' };
  get('#quota-fallback-status').textContent = fallback
    ? `${receivedDate.format(fallback.at)} · ${names[fallback.from]} ${fallback.cause === 'app-budget' ? '앱 월 한도' : 'API 사용 한도'} · ${names[fallback.to]}로 전환` : '';
  get('#settings-fields').disabled = false;
  budgetFields.disabled = false;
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
  values.quotaFallback = quotaFallback.checked;
  values.openaiMonthlyUsd = replyForm.elements.openaiMonthlyUsd.valueAsNumber;
  values.openrouterMonthlyUsd = replyForm.elements.openrouterMonthlyUsd.valueAsNumber;
  void applySettings(values);
});
reset.addEventListener('click', () => void applySettings({ reset: true }));

async function applySettings(values) {
  const fields = get('#settings-fields');
  fields.disabled = true;
  budgetFields.disabled = true;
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
    budgetFields.disabled = false;
  }
}

const usagePeriod = get('#usage-period');
const usagePlatform = get('#usage-platform');
const usageProvider = get('#usage-provider');
const usageDetail = get('#usage-detail');
const number = new Intl.NumberFormat('ko-KR');
const usageUsd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 6 });
const channelNames = { instagram: 'Instagram', x: 'X', xchat: 'X DM', preview: '미리보기', unassigned: '연결 미분류' };
const providerNames = { openai: 'OpenAI', openrouter: 'OpenRouter', tavily: 'Tavily' };
let usageReport;

function renderUsage() {
  if (!usageReport) return;
  const rows = usageReport.rows.filter(row =>
    (usagePlatform.value === 'all' || usagePlatform.value === row.platform) &&
    (usageProvider.value === 'all' || usageProvider.value === row.provider));
  const previous = usagePlatform.value === 'all' ? usageReport.previous.filter(row =>
    usageProvider.value === 'all' || usageProvider.value === row.provider) : [];
  const totals = rows.reduce((total, row) => ({
    calls: total.calls + row.calls,
    tokens: total.tokens + row.input + row.output,
    usd: total.usd + row.usd,
  }), { calls: 0, tokens: 0, usd: previous.reduce((sum, row) => sum + row.usd, 0) });
  get('#usage-calls').textContent = number.format(totals.calls);
  get('#usage-tokens').textContent = number.format(totals.tokens);
  get('#usage-cost').textContent = usageUsd.format(totals.usd);
  const tbody = get('#usage-rows');
  tbody.replaceChildren();
  const makeRow = (title, detail, apiName, operation, calls, tokens, cost) => {
    const tr = document.createElement('tr');
    const connection = textNode('td', title);
    if (detail) connection.append(textNode('small', detail));
    const service = textNode('td', apiName);
    if (operation) service.append(textNode('small', operation));
    tr.append(connection, service, textNode('td', calls), textNode('td', tokens), textNode('td', cost));
    tbody.append(tr);
  };
  for (const row of rows) {
    makeRow(channelNames[row.platform] ?? row.platform, row.accountLabel, providerNames[row.provider] ?? row.provider,
      [row.operation === 'search' ? '웹검색' : '답글 생성', row.model].filter(Boolean).join(' · '),
      number.format(row.calls), row.provider === 'tavily' ? '–' : `${number.format(row.input)} / ${number.format(row.output)}`,
      row.provider === 'tavily' ? '–' : `${row.estimatedUsd ? '≈ ' : ''}${usageUsd.format(row.usd)}`);
  }
  for (const row of previous) makeRow('상세 집계 이전', '', providerNames[row.provider], '', '–', '–', usageUsd.format(row.usd));
  usageDetail.textContent = rows.length || previous.length
    ? '토큰은 API가 보고한 사용량입니다. Tavily 비용은 집계되지 않습니다. 다른 앱에서 같은 키로 호출한 사용량은 여기에서 볼 수 없습니다.'
    : '선택한 기간과 연결에 기록된 사용량이 없습니다.';
}

async function loadUsage() {
  const selected = usagePeriod.value;
  const result = await api('/ops/usage' + (selected ? '?month=' + encodeURIComponent(selected) : ''));
  if (usagePeriod.value !== selected) return;
  usageReport = result;
  usagePeriod.replaceChildren(...result.periods.map(period => new Option(period, period)));
  usagePeriod.value = result.period;
  usagePeriod.disabled = false;
  renderUsage();
}

usagePeriod.addEventListener('change', () => void loadUsage().catch(error => { usageDetail.textContent = error.message; }));
usagePlatform.addEventListener('change', renderUsage);
usageProvider.addEventListener('change', renderUsage);

const passwordForm = get('#admin-password');
const adminFields = get('#admin-fields');
const bootstrapButton = get('#admin-bootstrap-button');
const bootstrapValue = get('#admin-bootstrap-value');

async function loadAdmin() {
  const admin = await api('/ops/admin');
  adminFields.disabled = !admin.username;
  get('#admin-username').textContent = admin.username || '관리자 계정 미설정';
  get('#admin-user-field').value = admin.username ?? '';
  get('#admin-session').hidden = !admin.username;
  get('#admin-session-kind').textContent = admin.publicSession ? '공개 주소의 관리자 세션' : 'Tailscale 소유자 접속';
  get('#admin-logout').hidden = !admin.publicSession;
  get('#admin-bootstrap').hidden = !admin.initialAvailable && !bootstrapValue.value;
  bootstrapButton.hidden = !admin.initialAvailable;
}

bootstrapButton.addEventListener('click', () => void act(bootstrapButton, async () => {
  const { password } = await api('/ops/admin/initial', {});
  bootstrapValue.value = password;
  bootstrapButton.hidden = true;
  get('#admin-bootstrap-result').hidden = false;
  bootstrapValue.focus();
  bootstrapValue.select();
}));

passwordForm.addEventListener('submit', event => {
  event.preventDefault();
  const fields = Object.fromEntries(new FormData(passwordForm));
  adminFields.disabled = true;
  void (async () => {
    try {
      await api('/ops/admin/password', fields);
      passwordForm.reset();
      bootstrapValue.value = '';
      get('#admin-bootstrap-result').hidden = true;
      if (!get('#admin-logout').hidden) window.location.assign('/admin/login');
      else {
        await loadAdmin();
        message.textContent = '관리자 로그인 정보를 변경했습니다.';
      }
    } catch (error) {
      message.textContent = error.message;
    } finally {
      adminFields.disabled = false;
    }
  })();
});

const logoutButton = get('#admin-logout');
logoutButton.addEventListener('click', () => void act(logoutButton, async () => {
  await api('/ops/admin/logout', {});
  window.location.assign('/admin/login');
}));

try {
  await refresh();
} catch (error) {
  message.textContent = error.message;
}
