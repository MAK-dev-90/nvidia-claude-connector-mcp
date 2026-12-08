/* Small progressive enhancements: copy buttons and the contact mailto builder.
   Everything still works with JavaScript disabled. */

import { SUPPORT_EMAIL, buildMailto } from './mailto.js';

/* ---------------- copy buttons ---------------- */

for (const button of document.querySelectorAll('[data-copy], [data-copy-target]')) {
  button.addEventListener('click', async () => {
    const selector = button.dataset.copy ?? `#${button.dataset.copyTarget}`;
    const target = document.querySelector(selector);
    const text = target?.textContent?.trim() ?? '';
    try {
      await navigator.clipboard.writeText(text);
      button.dataset.copied = 'true';
      const original = button.textContent;
      button.textContent = 'Copied';
      setTimeout(() => {
        button.dataset.copied = 'false';
        button.textContent = original;
      }, 1600);
    } catch {
      button.textContent = 'Press ⌘C';
    }
  });
}

/* ---------------- contact form → email ---------------- */

const form = document.querySelector('form.contact');
if (form) {
  const status = form.querySelector('.form-status');

  form.addEventListener('submit', (event) => {
    event.preventDefault();

    const data = new FormData(form);
    const name = String(data.get('name') ?? '').trim();
    const email = String(data.get('email') ?? '').trim();
    const topic = String(data.get('topic') ?? 'Support').trim();
    const message = String(data.get('message') ?? '').trim();

    if (!message) {
      setStatus('Please write a message first.', 'error');
      form.querySelector('textarea')?.focus();
      return;
    }

    const href = buildMailto({ name, email, topic, message, page: location.href });

    setStatus('Opening your mail app…', 'ok');
    const anchor = document.createElement('a');
    anchor.href = href;
    anchor.style.display = 'none';
    document.body.append(anchor);
    anchor.click();
    anchor.remove();

    setTimeout(() => {
      setStatus(`If nothing opened, write to ${SUPPORT_EMAIL} directly.`, 'ok');
    }, 1200);
  });

  form.querySelectorAll('input, textarea, select').forEach((field) => {
    field.addEventListener('input', () => setStatus(''));
  });

  function setStatus(text, state = '') {
    if (!status) return;
    status.textContent = text;
    if (state) status.dataset.state = state;
    else delete status.dataset.state;
  }
}
