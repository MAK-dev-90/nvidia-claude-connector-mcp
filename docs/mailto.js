/** Pure helpers for the Contact Us flow — kept separate so they can be tested. */

export const SUPPORT_EMAIL = 'eng.moustafa.it@gmail.com';

/**
 * Build a mailto: URL addressed to the support inbox.
 * @param {{name?: string, email?: string, topic?: string, message: string, page?: string}} input
 * @returns {string}
 */
export function buildMailto({ name = '', email = '', topic = 'Support', message, page = '' }) {
  const who = name || email || 'question';
  const subject = `[${topic}] nvidia-claude-connector — ${who}`;
  const body = [
    message,
    '',
    '—',
    name ? `Name: ${name}` : null,
    email ? `Reply to: ${email}` : null,
    page ? `Sent from: ${page}` : null,
  ]
    .filter(Boolean)
    .join('\n');

  return `mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}
