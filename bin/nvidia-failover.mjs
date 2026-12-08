#!/usr/bin/env node
/**
 * nvidia-failover — a local Anthropic-API-compatible router with automatic
 * NVIDIA fallback.
 *
 * Claude Code points at this process instead of api.anthropic.com
 * (ANTHROPIC_BASE_URL). Behaviour:
 *
 *   1. Requests are forwarded to Anthropic untouched and the reply is streamed
 *      straight back, so with quota available nothing changes at all.
 *   2. If Anthropic answers with a usage / rate / credit / overload error
 *      (429, 402, 529, 5xx, or a body mentioning a usage limit), the request is
 *      translated to OpenAI chat-completions, sent to NVIDIA, and the answer is
 *      translated back into Anthropic SSE events — tool_use and
 *      input_json_delta included — so the session continues instead of dying.
 *
 * Only requests that arrive before streaming starts can be rerouted, which is
 * exactly the case for a limit refusal: Anthropic rejects immediately.
 *
 *   nvidia-failover --port 8790
 */

import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { model as defaultModelName, redact, resolveApiKey } from '../lib/config.mjs';
import { NvidiaError, chatJSON, chatStream } from '../lib/nvidia.mjs';
import { buildNvidiaPayload, isLimitError, toAnthropicMessage, STOP_REASON } from '../lib/anthropic.mjs';

const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) {
  process.stderr.write(
    [
      'nvidia-failover — Anthropic-compatible router with NVIDIA fallback',
      '',
      'Usage:',
      '  nvidia-failover [--port 8790] [--host 127.0.0.1]',
      '',
      'Then point a client at it:',
      '  ANTHROPIC_BASE_URL=http://127.0.0.1:8790 claude',
      '  (or just run `claude-nv`)',
      '',
      'Environment:',
      '  NVIDIA_API_KEY          key (otherwise read from the config file)',
      '  NVIDIA_MODEL            primary fallback model',
      '  NVIDIA_FALLBACK_MODELS  comma-separated models to try next',
      '  NVIDIA_TIMEOUT_MS       per-request ceiling, default 300000',
      '  ANTHROPIC_UPSTREAM      override https://api.anthropic.com',
      '  FORCE_NVIDIA=1          skip Anthropic entirely (for testing)',
      '  NVIDIA_DISABLE_TOOLS=1  never send tool definitions to NVIDIA',
      '',
    ].join('\n'),
  );
  process.exit(0);
}

function flagValue(name, fallback) {
  const index = argv.indexOf(`--${name}`);
  return index !== -1 && argv[index + 1] ? argv[index + 1] : fallback;
}

const PORT = Number(flagValue('port', process.env.PORT || 8790));
const HOST = flagValue('host', process.env.HOST || '127.0.0.1');
const ANTHROPIC_UPSTREAM = (process.env.ANTHROPIC_UPSTREAM || 'https://api.anthropic.com').replace(/\/+$/, '');
const FORCE_NVIDIA = process.env.FORCE_NVIDIA === '1';
const ENABLE_TOOLS = process.env.NVIDIA_DISABLE_TOOLS !== '1';
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const ANTHROPIC_TIMEOUT_MS = Number(process.env.ANTHROPIC_TIMEOUT_MS || 180_000);

const log = (...parts) => process.stderr.write(`[failover] ${parts.join(' ')}\n`);

const stats = { forwarded: 0, failedOver: 0, errors: 0, lastModel: null, firstFallbackAt: null };

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        req.destroy();
        reject(new Error('Request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function upstreamHeaders(req) {
  const headers = {};
  for (const name of ['authorization', 'x-api-key', 'anthropic-version', 'anthropic-beta', 'user-agent']) {
    const value = req.headers[name];
    if (value) headers[name] = value;
  }
  headers['content-type'] = 'application/json';
  headers['accept-encoding'] = 'identity';
  headers['anthropic-version'] ??= '2023-06-01';
  return headers;
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

function sendError(res, status, type, message) {
  sendJson(res, status, { type: 'error', error: { type, message } });
}

async function callAnthropic(req, raw) {
  try {
    const response = await fetch(`${ANTHROPIC_UPSTREAM}/v1/messages`, {
      method: 'POST',
      headers: upstreamHeaders(req),
      body: raw,
      signal: AbortSignal.timeout(ANTHROPIC_TIMEOUT_MS),
    });
    if (response.ok) return response;
    return { ok: false, status: response.status, bodyText: await response.text().catch(() => '') };
  } catch (error) {
    log(`Anthropic unreachable: ${error?.message ?? error}`);
    return null;
  }
}

async function passthrough(res, upstream, wantsStream) {
  const headers = {};
  for (const [name, value] of upstream.headers) {
    if (['content-type', 'cache-control', 'request-id'].includes(name)) headers[name] = value;
  }
  headers['content-type'] ??= wantsStream ? 'text/event-stream' : 'application/json';
  res.writeHead(upstream.status, headers);
  if (!upstream.body) return res.end();
  try {
    for await (const chunk of upstream.body) {
      if (!res.write(chunk)) await new Promise((resolve) => res.once('drain', resolve));
    }
  } catch {
    /* client disconnected */
  } finally {
    res.end();
  }
}

/* ------------------------------------------------------------------ */
/* /v1/messages                                                        */
/* ------------------------------------------------------------------ */

async function handleMessages(req, res) {
  const raw = await readBody(req);
  let body;
  try {
    body = JSON.parse(raw.toString('utf8') || '{}');
  } catch {
    return sendError(res, 400, 'invalid_request_error', 'Body must be valid JSON');
  }

  const wantsStream = body.stream === true;
  const forced = FORCE_NVIDIA || req.headers['x-nvidia-failover'] === '1';

  if (!forced) {
    const upstream = await callAnthropic(req, raw);
    if (upstream?.ok) {
      stats.forwarded++;
      return passthrough(res, upstream, wantsStream);
    }

    const status = upstream?.status ?? 0;
    const text = upstream?.bodyText ?? '';

    if (upstream && !isLimitError(status, text)) {
      // A real request problem (bad model, auth, malformed body) must surface
      // as itself rather than being disguised as a fallback answer.
      stats.errors++;
      res.writeHead(status, { 'content-type': 'application/json' });
      return res.end(text || JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'Upstream error' } }));
    }
    log(`Anthropic refused (${status || 'network'}) — falling back to NVIDIA`);
  } else {
    log(`forced NVIDIA path (${wantsStream ? 'stream' : 'json'})`);
  }

  return runNvidia(res, body, wantsStream);
}

/* ------------------------------------------------------------------ */
/* NVIDIA fallback                                                     */
/* ------------------------------------------------------------------ */

async function runNvidia(res, body, wantsStream) {
  if (!resolveApiKey()) {
    return sendError(
      res,
      500,
      'authentication_error',
      'Claude hit its limit and the NVIDIA fallback is not configured. Run `npx nvidia-claude-connector install` ' +
        'to store a key, or set NVIDIA_API_KEY.',
    );
  }

  const abort = new AbortController();
  res.on('close', () => abort.abort());

  const payloadBase = buildNvidiaPayload(body, { model: undefined, stream: wantsStream, enableTools: ENABLE_TOOLS });
  delete payloadBase.model; // lib/nvidia picks the next model from the chain

  try {
    if (!wantsStream) {
      const { json, model } = await chatJSON(payloadBase, { signal: abort.signal });
      markServed(model);
      return sendJson(res, 200, toAnthropicMessage(json, body.model ?? defaultModelName()));
    }

    const { body: stream, model } = await chatStream(payloadBase, { signal: abort.signal });
    markServed(model);
    return await streamAsAnthropic(res, stream, body.model ?? defaultModelName(), abort);
  } catch (error) {
    if (abort.signal.aborted) return;
    const message = error instanceof NvidiaError ? error.message : String(error?.message ?? error);
    log(`fallback failed: ${message.split('\n')[0]}`);
    return sendError(res, 502, 'api_error', `NVIDIA fallback failed. ${message}`);
  }
}

function markServed(model) {
  stats.failedOver++;
  stats.lastModel = model;
  stats.firstFallbackAt ??= new Date().toISOString();
}

async function streamAsAnthropic(res, upstreamBody, reportedModel, abort) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });

  const emit = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

  emit('message_start', {
    type: 'message_start',
    message: {
      id: `msg_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
      type: 'message',
      role: 'assistant',
      model: reportedModel,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    },
  });

  let nextBlock = 0;
  let textBlock = null;
  const toolBlocks = new Map();
  let finishReason = null;
  let usage = null;

  const closeText = () => {
    if (!textBlock) return;
    emit('content_block_stop', { type: 'content_block_stop', index: textBlock.index });
    textBlock = null;
  };

  const decoder = new TextDecoder();
  let buffer = '';

  try {
    for await (const chunk of upstreamBody) {
      buffer += decoder.decode(chunk, { stream: true }).replace(/\r\n/g, '\n');

      let separator;
      while ((separator = buffer.indexOf('\n\n')) !== -1) {
        const rawEvent = buffer.slice(0, separator);
        buffer = buffer.slice(separator + 2);

        const data = rawEvent
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trim())
          .join('\n');
        if (!data || data === '[DONE]') continue;

        let json;
        try {
          json = JSON.parse(data);
        } catch {
          continue;
        }
        if (json.error) throw new Error(json.error.message || 'NVIDIA stream error');
        if (json.usage) usage = json.usage;

        const choice = json.choices?.[0];
        if (!choice) continue;
        if (choice.finish_reason) finishReason = choice.finish_reason;
        const delta = choice.delta ?? {};

        if (typeof delta.content === 'string' && delta.content.length > 0) {
          if (!textBlock) {
            textBlock = { index: nextBlock++ };
            emit('content_block_start', {
              type: 'content_block_start',
              index: textBlock.index,
              content_block: { type: 'text', text: '' },
            });
          }
          emit('content_block_delta', {
            type: 'content_block_delta',
            index: textBlock.index,
            delta: { type: 'text_delta', text: delta.content },
          });
        }

        for (const call of delta.tool_calls ?? []) {
          const toolIndex = call.index ?? 0;
          let tracked = toolBlocks.get(toolIndex);
          if (!tracked) {
            closeText();
            tracked = {
              blockIndex: nextBlock++,
              id: call.id || `toolu_${randomUUID()}`,
              name: call.function?.name || 'unknown',
            };
            toolBlocks.set(toolIndex, tracked);
            emit('content_block_start', {
              type: 'content_block_start',
              index: tracked.blockIndex,
              content_block: { type: 'tool_use', id: tracked.id, name: tracked.name, input: {} },
            });
          }
          const partial = call.function?.arguments;
          if (typeof partial === 'string' && partial.length > 0) {
            emit('content_block_delta', {
              type: 'content_block_delta',
              index: tracked.blockIndex,
              delta: { type: 'input_json_delta', partial_json: partial },
            });
          }
        }
      }
    }
  } catch (error) {
    if (abort.signal.aborted) return;
    log(`stream failed: ${error?.message ?? error}`);
    emit('error', { type: 'error', error: { type: 'api_error', message: `NVIDIA stream failed: ${error?.message ?? error}` } });
    return res.end();
  }

  closeText();
  for (const tracked of [...toolBlocks.values()].sort((a, b) => a.blockIndex - b.blockIndex)) {
    emit('content_block_stop', { type: 'content_block_stop', index: tracked.blockIndex });
  }

  emit('message_delta', {
    type: 'message_delta',
    delta: {
      stop_reason: toolBlocks.size > 0 ? 'tool_use' : (STOP_REASON[finishReason] ?? 'end_turn'),
      stop_sequence: null,
    },
    usage: { input_tokens: usage?.prompt_tokens ?? 0, output_tokens: usage?.completion_tokens ?? 0 },
  });
  emit('message_stop', { type: 'message_stop' });
  res.end();
}

/* ------------------------------------------------------------------ */
/* /v1/messages/count_tokens                                           */
/* ------------------------------------------------------------------ */

async function handleCountTokens(req, res) {
  const raw = await readBody(req);
  const upstream = await callAnthropic(req, raw);
  if (upstream?.ok) {
    const json = await upstream.json().catch(() => null);
    if (json) return sendJson(res, 200, json);
  }

  let characters = raw.length;
  try {
    characters = JSON.stringify(JSON.parse(raw.toString('utf8') || '{}')).length;
  } catch {
    /* fall back to raw length */
  }
  return sendJson(res, 200, { input_tokens: Math.max(1, Math.ceil(characters / 4)) });
}

/* ------------------------------------------------------------------ */
/* server                                                              */
/* ------------------------------------------------------------------ */

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  try {
    if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) {
      return sendJson(res, 200, {
        ok: true,
        mode: FORCE_NVIDIA ? 'forced-nvidia' : 'anthropic-with-fallback',
        anthropic: ANTHROPIC_UPSTREAM,
        primaryModel: defaultModelName(),
        lastModel: stats.lastModel,
        nvidiaKey: resolveApiKey() ? redact(resolveApiKey()) : 'missing',
        stats,
      });
    }

    if (url.pathname === '/v1/messages' && req.method === 'POST') return await handleMessages(req, res);
    if (url.pathname === '/v1/messages/count_tokens' && req.method === 'POST') return await handleCountTokens(req, res);

    return sendError(res, 404, 'not_found_error', `Not handled: ${req.method} ${url.pathname}`);
  } catch (error) {
    log(`unhandled: ${error?.stack ?? error}`);
    if (!res.headersSent) sendError(res, 500, 'api_error', String(error?.message ?? error));
    else res.end();
  }
});

server.listen(PORT, HOST, () => {
  log(`listening on http://${HOST}:${PORT}`);
  log(
    `mode=${FORCE_NVIDIA ? 'FORCED NVIDIA' : 'Anthropic → NVIDIA fallback'} · model=${defaultModelName()} · ` +
      `key=${resolveApiKey() ? redact(resolveApiKey()) : 'MISSING'}`,
  );
});

for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(() => process.exit(0)));
