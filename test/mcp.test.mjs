#!/usr/bin/env node
/**
 * MCP server tests: real stdio handshake and protocol frames every time;
 * live NVIDIA calls only when a key is present.
 *
 *   node test/mcp.test.mjs
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER =
  process.env.MCP_BIN || join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'nvidia-mcp.mjs');
const configHome = process.env.TEST_CONFIG_HOME || mkdtempSync(join(tmpdir(), 'ncb-test-'));
const hasKey = Boolean(process.env.NVIDIA_API_KEY) || existsSync(join(configHome, 'nvidia-claude-connector', 'env'));

const child = spawn(process.execPath, [SERVER], {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: { ...process.env, XDG_CONFIG_HOME: configHome },
});

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}
const skip = (name) => {
  checks.push({ name, ok: true });
  console.log(`SKIP  ${name} — no NVIDIA_API_KEY`);
};

child.stderr.setEncoding('utf8');
child.stderr.on('data', (chunk) => process.stderr.write(chunk.replace(/^/gm, '  [server] ')));

let buffer = '';
const pending = new Map();
let nextId = 1;

child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      throw new Error(`non-JSON on stdout: ${line.slice(0, 160)}`);
    }
    pending.get(message.id)?.resolve(message);
    pending.delete(message.id);
  }
});

function send(method, params) {
  const id = nextId++;
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout: ${method}`)), 200_000);
    pending.set(id, {
      resolve: (reply) => {
        clearTimeout(timer);
        reply.error ? reject(new Error(reply.error.message)) : resolve(reply.result);
      },
    });
  });
}

const notify = (method, params) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);

try {
  const init = await send('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '1.0.0' },
  });
  check('initialize negotiates protocol', init?.protocolVersion === '2025-06-18', `${init?.serverInfo?.name}@${init?.serverInfo?.version}`);
  check('declares tools capability', Boolean(init?.capabilities?.tools));
  check('ships usage instructions', typeof init?.instructions === 'string' && init.instructions.includes('NVIDIA'));

  notify('notifications/initialized', {});

  const { tools } = await send('tools/list', {});
  check('tools/list returns three tools', tools?.length === 3, tools?.map((tool) => tool.name).join(', '));
  for (const tool of tools ?? []) {
    check(`schema is well formed: ${tool.name}`, tool.inputSchema?.type === 'object' && Boolean(tool.description));
  }

  const unknownTool = await send('tools/call', { name: 'nope', arguments: {} });
  check('unknown tool is an isError result, not a crash', unknownTool?.isError === true);

  const badArgs = await send('tools/call', { name: 'nvidia_ask', arguments: {} });
  check('missing prompt is an isError result', badArgs?.isError === true, String(badArgs?.content?.[0]?.text).slice(0, 60));

  let rejected = false;
  try {
    await send('bogus/method', {});
  } catch {
    rejected = true;
  }
  check('unknown method returns a JSON-RPC error', rejected);

  if (hasKey) {
    const models = await send('tools/call', { name: 'nvidia_models', arguments: {} });
    check('nvidia_models live call', !models?.isError && /models available/.test(models?.content?.[0]?.text ?? ''), models?.content?.[0]?.text?.split('\n')[0]);

    const ask = await send('tools/call', {
      name: 'nvidia_ask',
      arguments: { prompt: 'Reply with exactly one word: PONG', max_tokens: 32 },
    });
    check('nvidia_ask live call', !ask?.isError && /PONG/i.test(ask?.content?.[0]?.text ?? ''), JSON.stringify((ask?.content?.[0]?.text ?? '').trim().slice(0, 50)));
    check('nvidia_ask returns usage metadata', typeof ask?.structuredContent?.usage?.total_tokens === 'number');
    check('nvidia_ask puts the answer text in structuredContent', typeof ask?.structuredContent?.text === 'string' && ask.structuredContent.text.length > 0);

    const chat = await send('tools/call', {
      name: 'nvidia_chat',
      arguments: {
        messages: [
          { role: 'user', content: 'My name is Ada.' },
          { role: 'assistant', content: 'Hello Ada.' },
          { role: 'user', content: 'What is my name? One word.' },
        ],
        max_tokens: 32,
      },
    });
    check('nvidia_chat keeps multi-turn state', /Ada/i.test(chat?.content?.[0]?.text ?? ''), JSON.stringify((chat?.content?.[0]?.text ?? '').trim().slice(0, 40)));
  } else {
    skip('nvidia_models live call');
    skip('nvidia_ask live call');
    skip('nvidia_ask returns usage metadata');
    skip('nvidia_chat keeps multi-turn state');
  }
} catch (error) {
  check('transport', false, error.message);
} finally {
  child.stdin.end();
  child.kill();
}

const failed = checks.filter((entry) => !entry.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
process.exit(failed.length === 0 ? 0 : 1);
