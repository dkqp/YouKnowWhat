const buttons = [...document.querySelectorAll('.sample')];
let currentRequest;
for (const button of buttons) {
  button.addEventListener('click', async () => {
    currentRequest?.abort();
    const request = new AbortController();
    currentRequest = request;
    for (const choice of buttons) choice.setAttribute('aria-pressed', String(choice === button));
    const text = button.dataset.text;
    document.querySelector('#question').textContent = text;
    const answer = document.querySelector('#answer');
    const sources = document.querySelector('#sources');
    answer.textContent = '예시를 불러오는 중…';
    sources.replaceChildren();
    try {
      const response = await fetch('/api/demo', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }), signal: request.signal,
      });
      const { draft } = await response.json();
      if (!response.ok || !draft) throw new Error();
      if (request.signal.aborted) return;
      answer.textContent = draft.text;
      for (const source of draft.sources) {
        const li = document.createElement('li');
        const a = document.createElement('a');
        a.href = source.url;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = source.title;
        li.append(a);
        sources.append(li);
      }
    } catch (error) {
      if (!request.signal.aborted) answer.textContent = '예시를 불러오지 못했습니다. 다시 선택해 주세요.';
    }
  });
}

const contact = document.querySelector('[data-contact]');
if (contact) {
  fetch('/api/info').then((res) => res.json()).then(({ contact: email }) => {
    if (!email) return;
    const link = document.createElement('a');
    link.href = `mailto:${email}`;
    link.textContent = email;
    contact.replaceChildren(link);
  }).catch(() => {});
}
