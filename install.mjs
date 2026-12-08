#!/usr/bin/env node
/**
 * nvidia-claude-connector installer.
 *
 *   npx nvidia-claude-connector                 interactive: asks for the API key
 *   npx nvidia-claude-connector --key nvapi-... non-interactive
 *   npx nvidia-claude-connector --check         validate the stored key and exit
 *
 * What it does:
 *   1. obtains an NVIDIA API key (flag → environment → prompt),
 *   2. validates it against the live API,
 *   3. stores it in the per-user config file with mode 0600,
 *   4. optionally registers the MCP server with Claude Code and Claude Desktop.
 *
 * It never writes the key into a client config file — clients are registered
 * with a command, and the server reads the key from the config file at runtime.
 */

import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CONFIG_DIR, ENV_FILE, redact, resolveApiKey, saveApiKey } from './lib/config.mjs';
import { listModels, validateKey } from './lib/nvidia.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const MCP_BIN = join(HERE, 'bin', 'nvidia-mcp.mjs');
const PACKAGE_NAME = 'nvidia-claude-connector';

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const valueOf = (name) => {
  const index = argv.indexOf(`--${name}`);
  return index !== -1 ? argv[index + 1] : undefined;
};

if (flag('help') || flag('h')) {
  process.stdout.write(
    [
      'nvidia-claude-connector — installer',
      '',
      'Usage:',
      '  npx nvidia-claude-connector [options]',
      '',
      'Options:',
      '  --key <nvapi-...>   use this key instead of prompting',
      '  --check             validate the stored key and print account models',
      '  --no-register       only store the key, do not touch client configs',
      '  --no-save           validate only, do not write the key to disk',
      '  --local             register clients against this checkout instead of npx',
      '  --only <code|desktop>  register exactly one client',
      '  --yes               accept defaults, no questions',
      '  --dry-run           show what would change without writing',
      '',
    ].join('\n'),
  );
  process.exit(0);
}

const dryRun = flag('dry-run');
const assumeYes = flag('yes');
const skipSave = flag('no-save');
const skipRegister = flag('no-register');
const useLocalPaths = flag('local');
const onlyClient = valueOf('only');

const say = (text = '') => process.stdout.write(`${text}\n`);
const warn = (text) => process.stderr.write(`${text}\n`);

/* ------------------------------------------------------------------ */
/* prompting                                                           */
/* ------------------------------------------------------------------ */

function promptHidden(question) {
  return new Promise((resolve) => {
    const { stdin, stdout } = process;
    if (!stdin.isTTY) return resolve(null);

    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    stdout.write(question);

    let value = '';
    const finish = (result) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off('data', onData);
      stdout.write('\n');
      resolve(result);
    };
    const onData = (chunk) => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n') return finish(value.trim());
        if (char === '\u0003') return finish(null);
        if (char === '\u007f' || char === '\b') {
          if (value.length > 0) {
            value = value.slice(0, -1);
            stdout.write('\b \b');
          }
          continue;
        }
        value += char;
        stdout.write('*');
      }
    };
    stdin.on('data', onData);
  });
}

async function confirm(question, defaultValue) {
  if (assumeYes || !process.stdin.isTTY) return defaultValue;
  const answer = await promptHidden(`${question} ${defaultValue ? '[Y/n]' : '[y/N]'} `);
  if (answer === null) return defaultValue;
  const lowered = answer.toLowerCase();
  if (!lowered) return defaultValue;
  return lowered === 'y' || lowered === 'yes';
}

/* ------------------------------------------------------------------ */
/* client registration                                                 */
/* ------------------------------------------------------------------ */

function npxCommand() {
  return process.platform === 'win32' ? 'npx.cmd' : 'npx';
}

function mcpEntry() {
  if (useLocalPaths) {
    return { command: process.execPath, args: [MCP_BIN] };
  }
  return { command: npxCommand(), args: ['-y', '-p', PACKAGE_NAME, 'nvidia-mcp'] };
}

function hasClaudeCli() {
  const probe = spawnSync(process.platform === 'win32' ? 'claude.cmd' : 'claude', ['--version'], { stdio: 'ignore' });
  return probe.status === 0;
}

function registerClaudeCode() {
  const entry = mcpEntry();
  if (dryRun) {
    say(`  would run: claude mcp add nvidia -s user -- ${entry.command} ${entry.args.join(' ')}`);
    return true;
  }

  spawnSync(process.platform === 'win32' ? 'claude.cmd' : 'claude', ['mcp', 'remove', 'nvidia', '-s', 'user'], {
    stdio: 'ignore',
  });
  const added = spawnSync(
    process.platform === 'win32' ? 'claude.cmd' : 'claude',
    ['mcp', 'add', 'nvidia', '-s', 'user', '--', entry.command, ...entry.args],
    { stdio: 'inherit' },
  );
  return added.status === 0;
}

function desktopConfigPath() {
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  }
  if (process.platform === 'win32') {
    return join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json');
  }
  return join(homedir(), '.config', 'Claude', 'claude_desktop_config.json');
}

function desktopInstalled() {
  return existsSync(dirname(desktopConfigPath()));
}

function registerClaudeDesktop() {
  const path = desktopConfigPath();
  const entry = mcpEntry();

  let config = {};
  if (existsSync(path)) {
    try {
      config = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      warn(`  could not parse ${path} — leaving it untouched (fix the JSON and re-run).`);
      return false;
    }
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    warn(`  unexpected content in ${path} — leaving it untouched.`);
    return false;
  }

  config.mcpServers = { ...(config.mcpServers ?? {}), nvidia: entry };

  if (dryRun) {
    say(`  would merge into ${path}: ${JSON.stringify({ mcpServers: { nvidia: entry } })}`);
    return true;
  }

  mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path)) copyFileSync(path, `${path}.bak-${Date.now()}`);
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
  return true;
}

/* ------------------------------------------------------------------ */
/* main                                                                */
/* ------------------------------------------------------------------ */

say('');
say('  nvidia-claude-connector — NVIDIA models for Claude');
say('');

if (flag('check')) {
  const existing = resolveApiKey();
  if (!existing) {
    warn(`No key found. Run this installer without --check, or set NVIDIA_API_KEY.\nConfig file: ${ENV_FILE}`);
    process.exit(1);
  }
  try {
    if (!(await validateKey(existing))) throw new Error('NVIDIA rejected the key (401/403)');
    const models = await listModels(existing).catch(() => []);
    say(`  key      ${redact(existing)} (${ENV_FILE})`);
    say(`  models   ${models.length} available`);
    for (const id of models.slice(0, 12)) say(`           - ${id}`);
    if (models.length > 12) say(`           … and ${models.length - 12} more`);
    process.exit(0);
  } catch (error) {
    warn(`  key check failed: ${error.message}`);
    process.exit(1);
  }
}

let key = valueOf('key') || resolveApiKey();

if (key && valueOf('key') === undefined) {
  const reuse = await confirm(`  Use the key already configured (${redact(key)})?`, true);
  if (!reuse) key = await promptHidden('  NVIDIA API key (nvapi-...): ');
}

if (!key) {
  if (process.stdin.isTTY) {
    say('  Needs a free NVIDIA API key from https://build.nvidia.com');
    key = await promptHidden('  NVIDIA API key (nvapi-...): ');
  } else {
    warn('  No API key available and stdin is not a terminal. Re-run with --key nvapi-...');
    process.exit(1);
  }
}

key = String(key || '').trim();
if (!key) {
  warn('  No key provided — nothing to do.');
  process.exit(1);
}

let models = [];
try {
  const authorised = await validateKey(key);
  if (!authorised) throw new Error('NVIDIA rejected the key (401/403)');
  models = await listModels(key).catch(() => []);
} catch (error) {
  warn(`  That key did not work: ${error.message}`);
  warn('  Get a free key at https://build.nvidia.com and try again.');
  process.exit(1);
}
say(`  key      ${redact(key)} ✓ (${models.length} models reachable)`);

if (!skipSave) {
  if (dryRun) {
    say(`  would save to ${ENV_FILE} (mode 600)`);
  } else {
    saveApiKey(key);
    say(`  saved    ${ENV_FILE}`);
  }
}

if (!skipRegister) {
  say('');
  say('  Registering the MCP server:');

  const wantCode = onlyClient ? onlyClient === 'code' : hasClaudeCli() && (await confirm('    Claude Code (CLI)?', true));
  if (wantCode) {
    const ok = registerClaudeCode();
    say(`    Claude Code      ${ok ? '✓ registered as "nvidia"' : '✗ failed (run `claude mcp add` manually)'}`);
  } else if (!onlyClient) {
    say('    Claude Code      skipped (CLI not found)');
  }

  const wantDesktop = onlyClient
    ? onlyClient === 'desktop'
    : desktopInstalled() && (await confirm('    Claude Desktop app?', false));
  if (wantDesktop) {
    const ok = registerClaudeDesktop();
    say(`    Claude Desktop   ${ok ? '✓ registered as "nvidia" (restart the app)' : '✗ failed'}`);
  }
}

say('');
say('  Next:');
say('    Claude Code    nvidia_ask / nvidia_chat / nvidia_models tools are available');
say('                   after restarting the session (`claude mcp list` to verify).');
say('    Automatic      claude-nv        # Claude Code with NVIDIA failover');
say('    failover       (npx -y -p nvidia-claude-connector claude-nv)');
say('');
say(`  Config: ${CONFIG_DIR}`);
say(`  Key:    ${redact(key)}`);
say('');
