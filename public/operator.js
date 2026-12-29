const get = (selector) => document.querySelector(selector);
const message = get('#message');
const edits = new Map();
const selected = new Set();
const editors = new Map();
let settings;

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
  const inbox = get('#inbox');
  editors.clear();
  inbox.replaceChildren();
  if (items.length === 0) inbox.append(textNode('p', '아직 받은 멘션이나 테스트 DM이 없습니다.'));
  for (const item of items) {
    const article = document.createElement('article');
    const chatTest = item.platform === 'xchat';
    const state = { new: '수신', ready: '검토 가능', ignored: '호출 문구 없음', sent: chatTest ? 'DM 보냄' : '게시됨',
      review: chatTest ? '발송 결과 확인 필요' : '게시 결과 확인 필요', sending: '처리 중' };
    const platform = { x: 'X', xchat: 'X 테스트 DM', instagram: 'Instagram' }[item.platform];
    article.append(textNode('h3', `${platform} · ${state[item.status]}`));
    const context = item.prompt || (item.platform === 'instagram' ? `멘션 ID ${item.comment || item.target}` : '');
    article.append(textNode('p', context));
    if (item.platform === 'x') {
      const source = textNode('a', 'X 원글 열기');
      source.href = `https://x.com/i/web/status/${item.target}`;
      source.target = '_blank';
      source.rel = 'noopener noreferrer';
      const paragraph = document.createElement('p');
      paragraph.append(source);
      article.append(paragraph);
    }
    if (item.posted) article.append(textNode('p', `${chatTest ? 'DM' : '게시'} ID ${item.posted}`));
    if (item.status === 'review') article.append(textNode('p', chatTest
      ? 'X Chat의 테스트 대화에서 답장 도착 여부를 확인해 주세요.'
      : '원글에서 게시 결과를 확인해 주세요. 이 앱은 같은 멘션에 다시 게시하지 않습니다.'));
    const endpoint = `/ops/inbox/${item.id}`;
    const actions = document.createElement('div');
    actions.className = 'controls';
    const buttons = [];
    function addButton(label, callback, enabled = true) {
      const button = textNode('button', label);
      button.type = 'button';
      button.disabled = !enabled;
      button.addEventListener('click', () => act(button, callback, buttons));
      buttons.push(button);
      actions.append(button);
    }
    if (['new', 'ready'].includes(item.status)) {
      addButton(item.status === 'new' ? '원문 확인 및 초안 만들기' : '초안 다시 만들기', async () => {
        const { draft, ignored } = await api(`${endpoint}/draft`, { search: get('#search').checked });
        edits.delete(item.id);
        await loadInbox();
        if (ignored) return '봇을 먼저 멘션하는 호출 문구가 없어 건너뛰었습니다.';
        return draft ? '초안을 만들었습니다.' : '원문을 불러왔습니다. 답글을 직접 작성할 수 있습니다.';
      });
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
      if (!chatTest && canSend) {
        editors.set(item.id, editor);
        const label = document.createElement('label');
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
        article.append(textNode('p', '이 DM 테스트의 범위는 초안 검토까지입니다.'));
      } else {
        addButton(chatTest ? 'DM 답장 보내기' : '답글 게시', async () => {
          let error;
          try { await api(`${endpoint}/publish`, { text: editor.value }); }
          catch (result) { error = result; }
          if (!error) edits.delete(item.id);
          await loadInbox();
          if (error) throw error;
          return chatTest ? '테스트 대화에 DM 답장을 보냈습니다.' : '답글이 게시됐습니다.';
        }, canSend);
      }
    } else if (item.draft) {
      article.append(textNode('p', item.draft));
    }
    if (item.sources) {
      const sources = document.createElement('ul');
      sources.className = 'sources';
      sourcesList(sources, JSON.parse(item.sources));
      article.append(sources);
    }
    addButton('기록 삭제', async () => {
      await api(`${endpoint}/delete`, {});
      edits.delete(item.id);
      await loadInbox();
      return '앱에 저장된 원문과 초안을 지웠습니다.';
    }, item.status !== 'sending');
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
  const batch = [...selected].map((id) => ({ id, text: editors.get(id).value }));
  publishingBatch = true;
  get('.inbox-items').disabled = true;
  updateSelection();
  message.textContent = `${batch.length}건 게시 중…`;
  let sent = 0;
  const errors = new Set();
  try {
    for (const { id, text } of batch) {
      try {
        await api(`/ops/inbox/${id}/publish`, { text });
        edits.delete(id);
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

get('#preview').addEventListener('submit', (event) => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button');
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

async function refresh() {
  settings = await api('/ops/status');
  const modelProvider = settings.replyMode === 'openrouter' ? 'OpenRouter' : 'OpenAI API';
  const replyStatus = settings.replyMode === 'mechanical' ? '미리 정한 답변' :
    settings.model ? `Claude Agent SDK · ${modelProvider}` : `${modelProvider} 키 미설정 · 저장된 예시만 사용`;
  const searchStatus = { openai: 'OpenAI', tavily: 'Tavily' }[settings.searchProvider] || '꺼짐';
  get('#connections').textContent = [
    `Instagram ${settings.instagram ? '환경값 설정됨' : '설정 전'}`,
    `Instagram 자동 게시 ${settings.instagramAuto.enabled ? '켜짐' : '꺼짐'}`,
    `X ${settings.x.account ? `@${settings.x.account} 연결됨` : '연결 전'}`,
    `게시 허용 ${['instagram', 'x'].filter((name) => settings.publish[name]).map((name) => name === 'x' ? 'X' : 'Instagram').join(', ') || '꺼짐'}`,
    `답글 ${replyStatus}`,
    `웹 검색 ${searchStatus}`,
  ].join(' · ');
  connect.disabled = !settings.x.configured;
  poll.disabled = !settings.x.account;
  pollChat.hidden = !settings.xChat.configured;
  pollChat.disabled = !settings.xChat.pinConfigured;
  get('#search').disabled = !settings.search;
  if (!settings.search) get('#search').checked = false;
  const { minutes, running, last } = settings.collection;
  runCollection.disabled = !minutes || running;
  get('#collection-status').textContent = minutes
    ? [
      `${minutes}분마다 Instagram 웹훅 수신함과 X 멘션을 확인합니다.`,
      running ? '지금 수집 중입니다.' : '',
      last ? `최근 실행 ${new Date(last.finishedAt).toLocaleString('ko-KR')}. ${collectionSummary(last)}` : '',
    ].filter(Boolean).join(' ')
    : '예약 수집 꺼짐';
  await loadInbox();
}

try {
  await refresh();
} catch (error) {
  message.textContent = error.message;
}
