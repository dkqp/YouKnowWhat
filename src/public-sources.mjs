const htmlCharacters = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escape = (value) => value.replace(/[&<>"']/g, (character) => htmlCharacters[character]);

function sourceResults(code, reply, recent) {
  if (reply) {
    const links = JSON.parse(reply.public_sources);
    return `<section class="source-results" aria-labelledby="result-title">
      <h2 id="result-title">Reply <span class="source-code">${escape(reply.source_code)}</span></h2>
      <ul class="source-list">${links.map(({ url, title }) => `<li><a href="${escape(url)}">${escape(title)}</a><span>${escape(new URL(url).hostname)}</span></li>`).join('')}</ul>
    </section>`;
  }
  if (code) return '<p class="source-empty">Check the code in the reply and try again. Sources are available for 30 days from the original mention.</p>';
  if (!recent.length) return '<p class="source-empty">Sources will appear here as replies are posted.</p>';
  return `<section class="source-results" aria-labelledby="recent-title">
    <h2 id="recent-title">Recent replies</h2>
    <ul class="source-list">${recent.map((row) => {
      const [first] = JSON.parse(row.public_sources);
      const code = escape(row.source_code);
      return `<li><a class="source-recent" href="/sources?code=${code}"><span class="source-code">${code}</span><span>${escape(first.title)}</span></a></li>`;
    }).join('')}</ul>
  </section>`;
}

export function renderPublicSources({ code, reply, recent = [] }) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Sources · You know what?</title>
  <link rel="stylesheet" href="/style.css">
</head>
<body class="source-page">
  <header class="site-header"><a class="brand" href="/">You know what<span>?</span></a></header>
  <main class="source-main">
    <h1>Sources<span>.</span></h1>
    <form class="source-search" method="get" action="/sources">
      <label for="source-code">Enter the code in your Instagram reply</label>
      <div><input id="source-code" name="code" type="text" value="${escape(code)}" maxlength="8" pattern="[A-Fa-f0-9]{8}" autocomplete="off" autocapitalize="characters" spellcheck="false" required>
      <button class="primary" type="submit">Find sources</button></div>
    </form>
    ${sourceResults(code, reply, recent)}
    ${code ? '<a class="source-back" href="/sources">See recent replies</a>' : ''}
  </main>
  <footer class="site-footer"><a href="/privacy">Privacy</a><a href="/data-deletion">Data deletion</a></footer>
</body>
</html>`;
}
