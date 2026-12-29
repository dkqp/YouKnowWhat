const contact = document.querySelector('[data-contact]');
if (contact) {
  fetch('/api/info').then((res) => res.json()).then(({ contact: email }) => {
    if (!email) {
      contact.textContent = 'The contact address is temporarily unavailable.';
      return;
    }
    const link = document.createElement('a');
    link.href = `mailto:${email}`;
    link.textContent = email;
    contact.replaceChildren(link);
  }).catch(() => {
    contact.textContent = 'The contact address is temporarily unavailable. Please reload this page.';
  });
}
