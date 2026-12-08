#!/usr/bin/env node
/**
 * Unit tests for the site's Contact Us mailto builder.
 * The button must always address the support inbox, with a usable subject and
 * the visitor's details in the body.
 */

import { SUPPORT_EMAIL, buildMailto } from '../docs/mailto.js';

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

const parse = (href) => {
  const [scheme, query] = href.split('?');
  return { scheme, params: new URLSearchParams(query) };
};

{
  const href = buildMailto({ name: 'Ada', email: 'ada@example.com', topic: 'Bug report', message: 'It broke.', page: 'https://example.com/support.html' });
  const { scheme, params } = parse(href);

  check('addresses the support inbox', scheme === `mailto:${SUPPORT_EMAIL}`, scheme);
  check('inbox is the expected one', SUPPORT_EMAIL === 'eng.moustafa.it@gmail.com', SUPPORT_EMAIL);
  check('subject carries the topic', params.get('subject') === '[Bug report] nvidia-claude-connector — Ada', params.get('subject'));
  check('body carries the message', params.get('body')?.includes('It broke.'));
  check('body carries name and reply address', /Name: Ada/.test(params.get('body')) && /Reply to: ada@example\.com/.test(params.get('body')));
  check('body records the page', /Sent from: https:\/\/example\.com\/support\.html/.test(params.get('body')));
}

{
  const { params } = parse(buildMailto({ message: 'Anonymous question' }));
  check('works without a name', params.get('subject')?.includes('Anonymous question') === false && params.get('subject')?.includes('question'));
  check('empty optional fields are omitted', !/Name:|Reply to:/.test(params.get('body')));
}

{
  const tricky = 'Line one & two? #hash=yes + plus\nnewline';
  const { params } = parse(buildMailto({ name: 'A & B', message: tricky }));
  check('special characters are encoded, not corrupted', params.get('body')?.includes('Line one & two? #hash=yes + plus\nnewline'));
}

{
  const href = buildMailto({ message: 'x'.repeat(1000) });
  check('long messages stay a single URL', !/\s/.test(href) && href.startsWith('mailto:'), `length=${href.length}`);
}

const failed = checks.filter((entry) => !entry.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
process.exit(failed.length === 0 ? 0 : 1);
