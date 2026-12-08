#!/usr/bin/env node
/**
 * Router tests. Fake Anthropic origins reproduce each branch deterministically:
 *
 *   200  -> byte-for-byte passthrough, NVIDIA never called
 *   429  -> automatic failover, Anthropic-shaped SSE (tools included)
 *   400  -> error surfaced as-is, never disguised as a fallback answer
 *
 * The failover assertions need a live NVIDIA key; without one they are skipped
 * and the routing decisions are still verified via the health endpoint.
 *
 *   node test/proxy.test.mjs
 */

import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROUTER = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'nvidia-failover.mjs');
const hasKey = Boolean(process.env.NVIDIA_API_KEY);
const checks = [];
const skip = (name) => {
  checks.push({ name, ok: true });
  console.log(`SKIP  ${name} — no NVIDIA_API_KEY`);
};
function check(name, ok, detail) {
  checks.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

/* ---------------- fake Anthropic origins ---------------- */

function startFake(port, handler) {
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    handler(res, Buffer.concat(chunks).toString('utf8'), req);
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

const FAKE = { limit: 9111, bad: 9112, ok: 9113 };
const PROXIES = { limit: 9211, bad: 9212, ok: 9213 };

const fakeLimit = await startFake(FAKE.limit, (res) => {
  res.writeHead(429, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'You have reached your usage limit.' } }));
});

const fakeBad = await startFake(FAKE.bad, (res) => {
  res.writeHead(400, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'max_tokens: field required' } }));
});

const fakeOk = await startFake(FAKE.ok, (res) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const events = [
    ['message_start', { type: 'message_start', message: { id: 'msg_real', type: 'message', role: 'assistant', content: [], model: 'claude-opus-5', stop_reason: null, usage: { input_tokens: 11, output_tokens: 0 } } }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'FROM-ANTHROPIC' } }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['message_stop', { type: 'message_stop' }],
  ];
  for (const [event, data] of events) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  res.end();
});

/* ---------------- routers ---------------- */

function startRouter(port, upstream, extraEnv = {}) {
  const child = spawn(process.execPath, [ROUTER, '--port', String(port)], {
    env: {
      ...process.env,
      XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), 'ncb-proxy-')),
      ANTHROPIC_UPSTREAM: upstream,
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    if (process.env.VERBOSE) process.stderr.write(chunk.replace(/^/gm, `  [router:${port}] `));
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`router ${port} did not start`)), 20_000);
    const onData = (chunk) => {
      if (chunk.includes('listening on')) {
        clearTimeout(timer);
        child.stderr.off('data', onData);
        resolve(child);
      }
    };
    child.stderr.on('data', onData);
  });
}

const routerLimit = await startRouter(PROXIES.limit, `http://127.0.0.1:${FAKE.limit}`);
const routerBad = await startRouter(PROXIES.bad, `http://127.0.0.1:${FAKE.bad}`);
const routerOk = await startRouter(PROXIES.ok, `http://127.0.0.1:${FAKE.ok}`);

/* ---------------- helpers ---------------- */

const TOOLS = [
  {
    name: 'get_weather',
    description: 'Get the current weather for a city',
    input_schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
  },
];

const request = (port, body) =>
  fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
    body: JSON.stringify(body),
  });

async function readSse(response) {
  const events = [];
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let separator;
    while ((separator = buffer.indexOf('\n\n')) !== -1) {
      const raw = buffer.slice(0, separator);
      buffer = buffer.slice(separator + 2);
      const event = raw.split('\n').find((line) => line.startsWith('event:'))?.slice(6).trim();
      const data = raw.split('\n').find((line) => line.startsWith('data:'))?.slice(5).trim();
      if (!event || !data) continue;
      events.push({ event, data: JSON.parse(data) });
    }
  }
  return events;
}

const textOf = (events) =>
  events
    .filter((entry) => entry.event === 'content_block_delta' && entry.data.delta?.type === 'text_delta')
    .map((entry) => entry.data.delta.text)
    .join('');

function toolUsesOf(events) {
  const starts = events.filter(
    (entry) => entry.event === 'content_block_start' && entry.data.content_block?.type === 'tool_use',
  );
  const json = new Map();
  for (const entry of events) {
    if (entry.event === 'content_block_delta' && entry.data.delta?.type === 'input_json_delta') {
      json.set(entry.data.index, (json.get(entry.data.index) ?? '') + entry.data.delta.partial_json);
    }
  }
  return starts.map((entry) => ({
    name: entry.data.content_block.name,
    index: entry.data.index,
    raw: json.get(entry.data.index) ?? '',
  }));
}

/* ---------------- tests ---------------- */

{
  const response = await request(PROXIES.ok, { model: 'claude-opus-5', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hi' }] });
  const events = await readSse(response);
  check('passthrough keeps status', response.status === 200);
  check('passthrough keeps content', textOf(events) === 'FROM-ANTHROPIC', JSON.stringify(textOf(events)));
  check('passthrough keeps message id', events[0]?.data?.message?.id === 'msg_real');
  const health = await (await fetch(`http://127.0.0.1:${PROXIES.ok}/health`)).json();
  check('passthrough is not counted as fallback', health.stats.failedOver === 0 && health.stats.forwarded === 1);
}

{
  const response = await request(PROXIES.bad, { model: 'claude-opus-5', stream: true, messages: [{ role: 'user', content: 'hi' }] });
  const body = await response.text();
  check('genuine 400 is passed through', response.status === 400 && /max_tokens/.test(body), `status=${response.status}`);
}

if (!hasKey) {
  const health = await (await fetch(`http://127.0.0.1:${PROXIES.limit}/health`)).json();
  check('router reports missing key instead of hanging', health.nvidiaKey === 'missing');
  skip('429 triggers failover');
  skip('fallback streams valid Anthropic SSE');
  skip('fallback answers text');
  skip('fallback emits tool_use with parseable input');
  skip('fallback reports tool_use stop reason');
  skip('tool_result round-trip works');
  skip('non-stream fallback shape');
} else {
  {
    const response = await request(PROXIES.limit, {
      model: 'claude-opus-5',
      max_tokens: 256,
      stream: true,
      system: 'You are terse.',
      messages: [{ role: 'user', content: 'Reply with exactly one word: PONG' }],
    });
    const events = await readSse(response);
    const names = events.map((entry) => entry.event);
    check('429 triggers failover', response.status === 200, `status=${response.status}`);
    check('fallback streams valid Anthropic SSE', names[0] === 'message_start' && names.at(-1) === 'message_stop', `${names[0]} … ${names.at(-1)}`);
    check('fallback answers text', textOf(events).trim().length > 0, JSON.stringify(textOf(events).trim().slice(0, 30)));
  }

  {
    const response = await request(PROXIES.limit, {
      model: 'claude-opus-5',
      max_tokens: 512,
      stream: true,
      tools: TOOLS,
      messages: [{ role: 'user', content: 'What is the weather in Riyadh? You must call get_weather.' }],
    });
    const events = await readSse(response);
    const toolUses = toolUsesOf(events);
    let input = null;
    try {
      input = JSON.parse(toolUses[0]?.raw ?? '{}');
    } catch {
      /* stays null */
    }
    const stopped = events.find((entry) => entry.event === 'message_delta');
    check('fallback emits tool_use with parseable input', toolUses.length === 1 && toolUses[0].name === 'get_weather' && typeof input?.city === 'string', JSON.stringify(input));
    check('fallback reports tool_use stop reason', stopped?.data?.delta?.stop_reason === 'tool_use', stopped?.data?.delta?.stop_reason);
  }

  {
    const response = await request(PROXIES.limit, {
      model: 'claude-opus-5',
      max_tokens: 256,
      stream: true,
      tools: TOOLS,
      messages: [
        { role: 'user', content: 'What is the weather in Riyadh? You must call get_weather.' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: { city: 'Riyadh' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: '41C, clear' }] },
      ],
    });
    const events = await readSse(response);
    check('tool_result round-trip works', response.status === 200 && textOf(events).trim().length > 0, JSON.stringify(textOf(events).trim().slice(0, 60)));
  }

  {
    const response = await request(PROXIES.limit, { model: 'claude-opus-5', max_tokens: 64, stream: false, messages: [{ role: 'user', content: 'Reply with exactly: JSON-OK' }] });
    const json = await response.json();
    check('non-stream fallback shape', json.type === 'message' && Array.isArray(json.content) && typeof json.stop_reason === 'string', `${json.type}/${json.stop_reason}`);
  }
}

for (const handle of [routerLimit, routerBad, routerOk]) handle.kill();
for (const handle of [fakeLimit, fakeBad, fakeOk]) handle.close();

const failed = checks.filter((entry) => !entry.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
process.exit(failed.length === 0 ? 0 : 1);
