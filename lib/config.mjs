/**
 * Configuration and credential resolution.
 *
 * Nothing is hard-coded to one machine. The key lives either in the
 * environment or in a per-user config file written by `install.mjs`:
 *
 *   Linux/macOS  $XDG_CONFIG_HOME/nvidia-claude-connector/env   (default ~/.config/...)
 *   Windows      %APPDATA%/nvidia-claude-connector/env
 *
 * File format is a single line: NVIDIA_API_KEY=nvapi-...
 */

import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

function configHome() {
  if (process.env.XDG_CONFIG_HOME) return process.env.XDG_CONFIG_HOME;
  if (process.platform === 'win32') return process.env.APPDATA || join(homedir(), 'AppData', 'Roaming');
  return join(homedir(), '.config');
}

export const CONFIG_DIR = join(configHome(), 'nvidia-claude-connector');
export const ENV_FILE = join(CONFIG_DIR, 'env');

export const DEFAULT_MODEL = 'nvidia/nemotron-3-ultra-550b-a55b';
export const DEFAULT_FALLBACK_MODELS = ['moonshotai/kimi-k3.1-pro', 'z-ai/glm-5.3-flash'];

export function model() {
  return process.env.NVIDIA_MODEL?.trim() || DEFAULT_MODEL;
}

export function fallbackModels() {
  const raw = process.env.NVIDIA_FALLBACK_MODELS;
  const list = raw === undefined ? DEFAULT_FALLBACK_MODELS : raw.split(',');
  return list.map((name) => name.trim()).filter(Boolean);
}

export function baseUrl() {
  return (process.env.NVIDIA_BASE_URL || 'https://integrate.api.nvidia.com/v1').replace(/\/+$/, '');
}

export function timeoutMs() {
  const value = Number(process.env.NVIDIA_TIMEOUT_MS || 300_000);
  return Number.isFinite(value) && value > 0 ? value : 300_000;
}

export function readKeyFromFile(path = ENV_FILE) {
  try {
    const match = readFileSync(path, 'utf8').match(/^\s*(?:export\s+)?NVIDIA_API_KEY\s*=\s*(.+?)\s*$/m);
    return match ? match[1].replace(/^["']|["']$/g, '').trim() : null;
  } catch {
    return null;
  }
}

/** Explicit value → environment → config file. */
export function resolveApiKey(explicit) {
  const trimmed = typeof explicit === 'string' ? explicit.trim() : '';
  return trimmed || process.env.NVIDIA_API_KEY?.trim() || readKeyFromFile() || null;
}

export function saveApiKey(key) {
  mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(ENV_FILE, `NVIDIA_API_KEY=${key}\n`, { mode: 0o600 });
  try {
    chmodSync(ENV_FILE, 0o600);
  } catch {
    /* best effort on platforms without POSIX modes */
  }
  return ENV_FILE;
}

export function redact(key) {
  if (!key) return '(none)';
  return key.length <= 10 ? '***' : `${key.slice(0, 6)}…${key.slice(-4)}`;
}
