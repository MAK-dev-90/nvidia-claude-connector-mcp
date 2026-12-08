#!/usr/bin/env node
/**
 * Local runner for the connector Worker.
 *
 * Runs the exact same `fetch` handler that Cloudflare deploys, on plain Node,
 * with an in-memory KV shim. Useful for developing and for the test suite,
 * which exercises the full OAuth handshake without a Cloudflare account.
 *
 *   node worker/dev-server.mjs --port 8787
 *   SECRET=dev-secret node worker/dev-server.mjs
 */

import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import worker from './src/index.js';

function flag(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index !== -1 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const PORT = Number(flag('port', process.env.PORT || 8787));
const HOST = flag('host', '127.0.0.1');
const SECRET = process.env.SECRET || 'local-dev-secret';

/** Minimal KV: get/put/delete with expirationTtl, matching the Workers contract. */
export function memoryKv() {
  const store = new Map();
  return {
    async get(key) {
      const entry = store.get(key);
      if (!entry) return null;
      if (entry.expiresAt && entry.expiresAt < Date.now()) {
        store.delete(key);
        return null;
      }
      return entry.value;
    },
    async put(key, value, options) {
      store.set(key, {
        value: String(value),
        expiresAt: options?.expirationTtl ? Date.now() + options.expirationTtl * 1000 : 0,
      });
    },
    async delete(key) {
      store.delete(key);
    },
    _size: () => store.size,
    _entries: () => [...store.entries()],
  };
}

export function createEnv(secret = SECRET) {
  return { SECRET: secret, KEYS: memoryKv() };
}

const env = createEnv();

function start() {
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks);

  const url = `http://${req.headers.host || `localhost:${PORT}`}${req.url}`;
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) value.forEach((item) => headers.append(name, item));
    else if (value !== undefined) headers.set(name, value);
  }

  let request;
  try {
    request = new Request(url, {
      method: req.method,
      headers,
      body: ['GET', 'HEAD'].includes(req.method) ? undefined : body,
      redirect: 'manual',
    });
  } catch (error) {
    res.writeHead(400).end(String(error?.message ?? error));
    return;
  }

  try {
    const response = await worker.fetch(request, env);
    const outHeaders = {};
    response.headers.forEach((value, name) => {
      outHeaders[name] = value;
    });
    const payload = response.body ? Buffer.from(await response.arrayBuffer()) : Buffer.alloc(0);
    res.writeHead(response.status, outHeaders);
    res.end(payload);
  } catch (error) {
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end(`worker threw: ${error?.stack ?? error}`);
  }
});

server.listen(PORT, HOST, () => {
  console.error(`connector dev server on http://${HOST}:${PORT}`);
  console.error(`  secret: ${SECRET === 'local-dev-secret' ? 'local-dev-secret (default)' : 'from environment'}`);
});
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) start();
