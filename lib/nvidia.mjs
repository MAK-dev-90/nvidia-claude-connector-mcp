/**
 * Minimal NVIDIA NIM client (OpenAI-compatible chat completions).
 *
 * Shared by the MCP server and the failover router so that model selection,
 * retries and error messages behave identically in both.
 *
 * Model policy: try the requested/default model, then an ordered fallback
 * list. Retry the same model once on transient statuses (NVIDIA's router does
 * queue-and-shed under load, which shows up as 503), move on otherwise.
 */

import { baseUrl, fallbackModels, model as defaultModel, resolveApiKey, timeoutMs } from './config.mjs';

const RETRYABLE = new Set([429, 500, 502, 503, 504]);

export class NvidiaError extends Error {
  constructor(message, { status = 0 } = {}) {
    super(message);
    this.name = 'NvidiaError';
    this.status = status;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function modelChain(primary) {
  return [...new Set([primary || defaultModel(), ...fallbackModels()].filter(Boolean))];
}

function explain(status, detail) {
  const hint =
    status === 401 || status === 403
      ? 'NVIDIA rejected the API key — check that it is valid and active (https://build.nvidia.com).'
      : status === 402
        ? 'The NVIDIA account is out of credits.'
        : status === 404
          ? 'That model is not available on this account — list models to see what is.'
          : status === 429
            ? 'NVIDIA is rate-limiting this key — retry shortly.'
            : status >= 500
              ? 'NVIDIA is overloaded — retry shortly or use a different model.'
              : 'NVIDIA rejected the request.';
  return `${hint} (HTTP ${status})${detail ? `\n${detail}` : ''}`;
}

/**
 * Try every model in the chain until one answers 2xx.
 * Returns the raw fetch Response plus the model that produced it.
 */
async function request(payloadBase, options = {}) {
  const key = resolveApiKey(options.key);
  if (!key) {
    throw new NvidiaError(
      'No NVIDIA API key found. Run `npx nvidia-claude-connector install`, set NVIDIA_API_KEY, ' +
        'or write NVIDIA_API_KEY=nvapi-... into the config file. Free keys: https://build.nvidia.com',
    );
  }

  const chain = modelChain(payloadBase.model ?? options.model);
  const accept = options.accept ?? 'application/json';
  const budget = options.timeoutMs ?? timeoutMs();
  let lastError = new NvidiaError('No model was tried.');

  for (const modelName of chain) {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (options.signal?.aborted) throw new NvidiaError('Cancelled.');

      const payload = { ...payloadBase, model: modelName };
      let response;
      try {
        response = await fetch(`${baseUrl()}/chat/completions`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${key}`,
            'Content-Type': 'application/json',
            Accept: accept,
          },
          body: JSON.stringify(payload),
          signal: options.signal
            ? AbortSignal.any([options.signal, AbortSignal.timeout(budget)])
            : AbortSignal.timeout(budget),
        });
      } catch (error) {
        if (options.signal?.aborted) throw new NvidiaError('Cancelled.');
        lastError =
          error?.name === 'TimeoutError'
            ? new NvidiaError(`${modelName}: no answer within ${Math.round(budget / 1000)}s.`, { status: 0 })
            : new NvidiaError(`${modelName}: unreachable (${error?.message ?? error}).`, { status: 0 });
        options.onAttempt?.({ model: modelName, attempt, transient: true, error: lastError });
        break; // this model is not answering; try the next one
      }

      if (response.ok) {
        return { response, model: modelName, key };
      }

      const detail = (await response.text().catch(() => '')).slice(0, 500);
      lastError = new NvidiaError(`${modelName}: ${explain(response.status, detail)}`, { status: response.status });
      const transient = RETRYABLE.has(response.status);
      options.onAttempt?.({ model: modelName, attempt, transient, status: response.status });

      if (!transient) break; // a 400/404 will not get better on retry
      await sleep(attempt === 0 ? 1500 : 3000);
    }
  }

  throw lastError;
}

/** One-shot completion. Returns { json, model }. */
export async function chatJSON(payloadBase, options = {}) {
  const { response, model: usedModel } = await request(payloadBase, { ...options, accept: 'application/json' });
  let json;
  try {
    json = await response.json();
  } catch {
    throw new NvidiaError('NVIDIA returned a response that was not valid JSON.');
  }
  return { json, model: usedModel };
}

/** Streaming completion. Returns { body, model } with a raw SSE body stream. */
export async function chatStream(payloadBase, options = {}) {
  const { response, model: usedModel } = await request(payloadBase, { ...options, accept: 'text/event-stream' });
  if (!response.body) throw new NvidiaError('NVIDIA returned an empty stream.');
  return { body: response.body, model: usedModel };
}

/**
 * Is this key real? NVIDIA's /v1/models answers 200 even for invalid keys, so
 * the only honest check is a one-token completion. Returns false for a
 * rejected key, throws for an ambiguous failure.
 */
export async function validateKey(key) {
  const resolved = resolveApiKey(key);
  if (!resolved) throw new NvidiaError('No NVIDIA API key found. Run `npx nvidia-claude-connector install` first.');

  let lastStatus = 0;
  for (const modelName of modelChain()) {
    let response;
    try {
      response = await fetch(`${baseUrl()}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${resolved}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: modelName, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1, stream: false }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      throw new NvidiaError(`Could not reach NVIDIA to validate the key: ${error?.message ?? error}`);
    }
    if (response.ok) return true;
    lastStatus = response.status;
    if (response.status === 401 || response.status === 403) return false;
  }
  throw new NvidiaError(`NVIDIA did not accept that key (HTTP ${lastStatus}).`);
}

export async function listModels(key) {
  const resolved = resolveApiKey(key);
  if (!resolved) throw new NvidiaError('No NVIDIA API key found. Run `npx nvidia-claude-connector install` first.');

  let response;
  try {
    response = await fetch(`${baseUrl()}/models`, {
      headers: { Authorization: `Bearer ${resolved}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(Math.min(timeoutMs(), 30_000)),
    });
  } catch (error) {
    throw new NvidiaError(`Could not reach NVIDIA: ${error?.message ?? error}`);
  }
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 400);
    throw new NvidiaError(explain(response.status, detail), { status: response.status });
  }
  const json = await response.json().catch(() => null);
  return (json?.data ?? []).map((entry) => entry?.id).filter(Boolean).sort();
}

/** Pull the answer out of an OpenAI-shaped completion, reasoning models included. */
export function extractAnswer(json) {
  const choice = json?.choices?.[0] ?? {};
  const message = choice.message ?? {};
  const content = typeof message.content === 'string' ? message.content.trim() : '';
  const reasoning = typeof message.reasoning_content === 'string' ? message.reasoning_content.trim() : '';

  let text = content;
  let warning;
  if (!text && reasoning) {
    text = reasoning;
    warning =
      'The model produced reasoning but no final answer — it ran out of `max_tokens`. Retry with a larger value.';
  }
  if (!text) {
    throw new NvidiaError(
      `The model returned an empty answer (finish_reason: ${choice.finish_reason ?? 'unknown'}). ` +
        'Try a larger max_tokens or a different model.',
    );
  }
  return { text: warning ? `${warning}\n\n${text}` : text, choice, usage: json?.usage ?? null };
}
