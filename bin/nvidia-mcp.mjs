#!/usr/bin/env node
/**
 * nvidia-mcp — MCP server (stdio) exposing NVIDIA-hosted models as tools.
 *
 * Claude can call these to hand work to an NVIDIA model: summaries, drafts,
 * translations, bulk extraction, code review, second opinions. Text generated
 * this way costs no Claude usage.
 *
 * Design constraints worth keeping:
 *   - stdout carries protocol frames only; every log line goes to stderr;
 *   - requests are handled independently, so a slow model never blocks ping;
 *   - tool failures come back as `isError` results, never as crashes.
 */

import { CONFIG_DIR, ENV_FILE, model as defaultModelName, redact, resolveApiKey } from '../lib/config.mjs';
import { NvidiaError, chatJSON, extractAnswer, listModels } from '../lib/nvidia.mjs';

const SERVER_NAME = 'nvidia-mcp';
const SERVER_VERSION = '0.1.0';
const SUPPORTED_PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const PREFERRED_PROTOCOL = '2025-06-18';

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  process.stderr.write(
    [
      'nvidia-mcp — MCP stdio server for NVIDIA-hosted models',
      '',
      'Usage (as an MCP server, not meant to be run by hand):',
      '  nvidia-mcp',
      '',
      'Environment:',
      '  NVIDIA_API_KEY       key (otherwise read from the config file)',
      '  NVIDIA_MODEL         default model',
      '  NVIDIA_FALLBACK_MODELS  comma-separated models to try next',
      '  NVIDIA_BASE_URL      default https://integrate.api.nvidia.com/v1',
      '  NVIDIA_TIMEOUT_MS    per-request ceiling, default 300000',
      '',
      `Config file: ${ENV_FILE}`,
      '',
      'Register it with:',
      '  claude mcp add nvidia -- npx -y nvidia-claude-connector',
      '',
    ].join('\n'),
  );
  process.exit(0);
}

const log = (...parts) => process.stderr.write(`[${SERVER_NAME}] ${parts.join(' ')}\n`);

/* ------------------------------------------------------------------ */
/* tools                                                               */
/* ------------------------------------------------------------------ */

const MODEL_ARG = {
  type: 'string',
  description:
    'Model id. Defaults to the server default. Good choices: nvidia/nemotron-3-ultra-550b-a55b ' +
    '(strong general model, fast), moonshotai/kimi-k3.1-pro (long context), z-ai/glm-5.3-flash (fast/cheap). ' +
    'Use nvidia_models to list what the key can actually reach.',
};

const TOOLS = [
  {
    name: 'nvidia_ask',
    title: 'Ask an NVIDIA-hosted model',
    description:
      'Send one prompt to a model hosted by NVIDIA (Nemotron, Kimi, Mistral, GLM, Gemma…) and get its ' +
      'answer back as text. Use it to offload work that would otherwise spend Claude usage: summarising ' +
      'long text, drafting boilerplate, bulk extraction, translation, code review, or a second opinion ' +
      'from a different model family. All generation happens on NVIDIA.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'The full task or question. Include every piece of context the model needs — it cannot see this conversation.',
        },
        system: { type: 'string', description: 'Optional system prompt, e.g. "You are a precise technical editor."' },
        model: MODEL_ARG,
        temperature: { type: 'number', description: '0–2 sampling temperature. Lower is more deterministic.' },
        max_tokens: { type: 'integer', description: 'Maximum tokens to generate (default 2048). Raise it for long answers.' },
        thinking: {
          type: 'boolean',
          description: 'Enable reasoning mode when the model supports it. Slower and token-hungry; default false.',
        },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'nvidia_chat',
    title: 'Continue a conversation with an NVIDIA-hosted model',
    description:
      'Same as nvidia_ask, but takes an explicit message array so a multi-turn exchange (context, previous ' +
      'answers, corrections) can be handed over intact.',
    inputSchema: {
      type: 'object',
      properties: {
        messages: {
          type: 'array',
          description: 'Conversation, oldest first.',
          items: {
            type: 'object',
            properties: {
              role: { type: 'string', enum: ['system', 'user', 'assistant'] },
              content: { type: 'string' },
            },
            required: ['role', 'content'],
            additionalProperties: false,
          },
        },
        model: MODEL_ARG,
        temperature: { type: 'number', description: '0–2 sampling temperature.' },
        max_tokens: { type: 'integer', description: 'Maximum tokens to generate (default 2048).' },
        thinking: { type: 'boolean', description: 'Enable reasoning mode. Default false.' },
      },
      required: ['messages'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'nvidia_models',
    title: 'List available NVIDIA models',
    description:
      'List model ids this NVIDIA API key can use, to pick a model for nvidia_ask / nvidia_chat.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
];

function numberOrUndefined(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function readMessages(input) {
  if (!Array.isArray(input) || input.length === 0) {
    throw new NvidiaError('`messages` must be a non-empty array of { role, content }.');
  }
  return input.map((message, index) => {
    const role = message?.role;
    if (!['system', 'user', 'assistant'].includes(role)) {
      throw new NvidiaError(`messages[${index}].role must be "system", "user" or "assistant".`);
    }
    if (typeof message.content !== 'string' || !message.content.trim()) {
      throw new NvidiaError(`messages[${index}].content must be a non-empty string.`);
    }
    return { role, content: message.content };
  });
}

async function callTool(name, args = {}) {
  switch (name) {
    case 'nvidia_ask': {
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
      if (!prompt) throw new NvidiaError('`prompt` is required and must be a non-empty string.');
      const messages = [];
      if (typeof args.system === 'string' && args.system.trim()) messages.push({ role: 'system', content: args.system });
      messages.push({ role: 'user', content: prompt });
      return complete({ messages, model: args.model, temperature: args.temperature, maxTokens: args.max_tokens, thinking: args.thinking });
    }

    case 'nvidia_chat':
      return complete({
        messages: readMessages(args.messages),
        model: args.model,
        temperature: args.temperature,
        maxTokens: args.max_tokens,
        thinking: args.thinking,
      });

    case 'nvidia_models': {
      const ids = await listModels();
      if (ids.length === 0) throw new NvidiaError('The account returned no models.');
      return {
        text: `${ids.length} models available:\n\n${ids.map((id) => `- ${id}`).join('\n')}`,
        meta: { count: ids.length, defaultModel: defaultModelName() },
      };
    }

    default:
      throw new NvidiaError(`Unknown tool: ${name}`);
  }
}

async function complete({ messages, model, temperature, maxTokens, thinking }) {
  const startedAt = Date.now();
  const payload = {
    messages,
    max_tokens: Number.isFinite(maxTokens) ? maxTokens : 2048,
    stream: false,
    chat_template_kwargs: { enable_thinking: thinking === true },
  };
  if (typeof model === 'string' && model.trim()) payload.model = model.trim();
  if (Number.isFinite(temperature)) payload.temperature = temperature;

  const { json, model: usedModel } = await chatJSON(payload, {
    onAttempt: ({ model: tried, status, attempt, transient }) =>
      log(`attempt ${tried} #${attempt + 1}${status ? ` -> ${status}` : ''}${transient ? ' (retrying)' : ''}`),
  });

  const { text, choice, usage } = extractAnswer(json);
  return {
    text,
    meta: {
      model: json?.model ?? usedModel,
      finishReason: choice?.finish_reason ?? null,
      usage,
      elapsedMs: Date.now() - startedAt,
    },
  };
}

/* ------------------------------------------------------------------ */
/* JSON-RPC over stdio                                                 */
/* ------------------------------------------------------------------ */

const write = (payload) => process.stdout.write(`${JSON.stringify(payload)}\n`);

const respond = (id, result) => write({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => write({ jsonrpc: '2.0', id, error: { code, message } });

async function handleRequest(message) {
  const { id, method, params } = message;
  const isNotification = id === undefined || id === null;

  switch (method) {
    case 'initialize': {
      const requested = params?.protocolVersion;
      respond(id, {
        protocolVersion: SUPPORTED_PROTOCOLS.includes(requested) ? requested : PREFERRED_PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        instructions:
          'These tools call models hosted by NVIDIA. Use nvidia_ask to delegate self-contained work — summaries, ' +
          'drafts, translations, bulk extraction, code review — so it spends no Claude usage, or to get a second ' +
          'opinion from another model family. Put all needed context in the prompt: the NVIDIA model cannot see ' +
          `this conversation. Default model: ${defaultModelName()}.`,
      });
      return;
    }

    case 'notifications/initialized':
    case 'notifications/cancelled':
    case 'notifications/roots/list_changed':
      return;

    case 'ping':
      if (!isNotification) respond(id, {});
      return;

    case 'tools/list':
      respond(id, { tools: TOOLS });
      return;

    case 'tools/call': {
      const name = params?.name;
      try {
        const { text, meta } = await callTool(name, params?.arguments ?? {});
        respond(id, { content: [{ type: 'text', text }], structuredContent: { text, ...meta }, isError: false });
      } catch (error) {
        const text = error instanceof NvidiaError ? error.message : `Unexpected failure: ${error?.message ?? error}`;
        log(`tool ${name} failed: ${text.split('\n')[0]}`);
        respond(id, { content: [{ type: 'text', text }], isError: true });
      }
      return;
    }

    case 'resources/list':
      respond(id, { resources: [] });
      return;

    case 'resources/templates/list':
      respond(id, { resourceTemplates: [] });
      return;

    case 'prompts/list':
      respond(id, { prompts: [] });
      return;

    case 'completion/complete':
      respond(id, { completion: { values: [] } });
      return;

    default:
      if (!isNotification) fail(id, -32601, `Method not found: ${method}`);
      return;
  }
}

function handleLine(line) {
  if (!line.startsWith('{')) return; // ignore stray headers/blank lines
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    fail(null, -32700, 'Parse error: invalid JSON');
    return;
  }
  handleRequest(message).catch((error) => {
    log(`request failed: ${error?.stack ?? error}`);
    if (message?.id !== undefined && message?.id !== null) fail(message.id, -32603, `Internal error: ${error?.message ?? error}`);
  });
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (line) handleLine(line);
  }
});
process.stdin.on('end', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));

const key = resolveApiKey();
log(
  `ready · model=${defaultModelName()} · key=${key ? redact(key) : `MISSING (looked at $NVIDIA_API_KEY and ${CONFIG_DIR})`}`,
);
