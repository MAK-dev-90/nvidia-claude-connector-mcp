#!/usr/bin/env node
/**
 * claude-nv — run Claude Code through the NVIDIA failover router.
 *
 *   claude-nv                      normal session, same flags as `claude`
 *   claude-nv -p "summarise this"  headless, same routing
 *
 * Starts the router in the background if it is not already healthy, exports
 * ANTHROPIC_BASE_URL, then execs Claude Code with the arguments you passed.
 * When your plan has quota the router is a pass-through, so nothing changes.
 */

import { spawn, spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROUTER = join(dirname(fileURLToPath(import.meta.url)), 'nvidia-failover.mjs');
const PORT = Number(process.env.NVIDIA_FAILOVER_PORT || 8790);
const BASE = `http://127.0.0.1:${PORT}`;

function logDir() {
  const preferred =
    process.env.NVIDIA_CLAUDE_CONNECTOR_LOG_DIR ||
    (process.env.XDG_CACHE_HOME ? join(process.env.XDG_CACHE_HOME, 'nvidia-claude-connector') : join(homedir(), '.cache', 'nvidia-claude-connector'));
  try {
    mkdirSync(preferred, { recursive: true });
    return preferred;
  } catch {
    const fallback = join(process.env.TMPDIR || '/tmp', 'nvidia-claude-connector');
    mkdirSync(fallback, { recursive: true });
    return fallback;
  }
}

async function healthy() {
  try {
    const response = await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(1500) });
    return response.ok;
  } catch {
    return false;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (!(await healthy())) {
  const logFile = join(logDir(), `router-${PORT}.log`);
  process.stderr.write(`starting NVIDIA failover router on :${PORT} (log: ${logFile})\n`);

  const handle = openSync(logFile, 'a');
  const child = spawn(process.execPath, [ROUTER, '--port', String(PORT)], {
    detached: true,
    stdio: ['ignore', handle, handle],
    env: process.env,
  });
  child.unref();
  closeSync(handle);

  let up = false;
  for (let i = 0; i < 100; i++) {
    if (await healthy()) {
      up = true;
      break;
    }
    await sleep(200);
  }
  if (!up) {
    process.stderr.write(`router did not become healthy; check ${logFile}\n`);
    process.exit(1);
  }
}

const args = process.argv.slice(2);
const result = spawnSync(process.platform === 'win32' ? 'claude.cmd' : 'claude', args, {
  stdio: 'inherit',
  env: { ...process.env, ANTHROPIC_BASE_URL: BASE },
  shell: process.platform === 'win32',
});

if (result.error) {
  process.stderr.write(`could not run claude: ${result.error.message}\n`);
  process.exit(127);
}
process.exit(result.status ?? 0);
