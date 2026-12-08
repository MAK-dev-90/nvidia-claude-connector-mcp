/**
 * Anthropic Messages API ⇄ OpenAI Chat Completions translation.
 *
 * The router forwards real Anthropic traffic when it can; this module only
 * runs on the fallback path, where it has to keep Claude Code working —
 * including multi-turn tool_use / tool_result exchanges, which is where naive
 * translators break.
 */

import { randomUUID } from 'node:crypto';

export const STOP_REASON = {
  stop: 'end_turn',
  length: 'max_tokens',
  tool_calls: 'tool_use',
  function_call: 'tool_use',
  content_filter: 'end_turn',
};

/* ------------------------------------------------------------------ */
/* request: Anthropic -> OpenAI                                        */
/* ------------------------------------------------------------------ */

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function imagePart(block) {
  const source = block?.source;
  if (source?.type !== 'base64' || !source.data) return null;
  return { type: 'image_url', image_url: { url: `data:${source.media_type || 'image/png'};base64,${source.data}` } };
}

export function messagesToOpenAI(body) {
  const out = [];

  const system = textOf(body.system).trim();
  if (system) out.push({ role: 'system', content: system });

  for (const message of body.messages ?? []) {
    const isAssistant = message?.role === 'assistant';
    const blocks = Array.isArray(message?.content)
      ? message.content
      : [{ type: 'text', text: String(message?.content ?? '') }];

    if (isAssistant) {
      const texts = [];
      const toolCalls = [];
      for (const block of blocks) {
        if (!block) continue;
        if (block.type === 'text' && block.text) texts.push(block.text);
        if (block.type === 'tool_use') {
          toolCalls.push({
            id: block.id,
            type: 'function',
            function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) },
          });
        }
      }
      const entry = { role: 'assistant' };
      const text = texts.join('\n');
      if (text) entry.content = text;
      if (toolCalls.length) {
        entry.tool_calls = toolCalls;
        entry.content ??= null;
      }
      if (entry.content !== undefined) out.push(entry);
      continue;
    }

    // A user turn can carry tool results; OpenAI requires those as separate
    // `role: "tool"` messages immediately before any new user text.
    const toolMessages = [];
    const parts = [];
    for (const block of blocks) {
      if (!block) continue;
      if (block.type === 'tool_result') {
        toolMessages.push({
          role: 'tool',
          tool_call_id: block.tool_use_id,
          content: typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? ''),
        });
        continue;
      }
      if (block.type === 'text' && block.text) {
        parts.push({ type: 'text', text: block.text });
        continue;
      }
      if (block.type === 'image') {
        const part = imagePart(block);
        if (part) parts.push(part);
      }
    }
    out.push(...toolMessages);
    if (parts.length) {
      const onlyText = parts.every((part) => part.type === 'text');
      out.push({ role: 'user', content: onlyText ? parts.map((part) => part.text).join('\n') : parts });
    }
  }

  return out;
}

export function toolsToOpenAI(body) {
  if (!Array.isArray(body.tools) || body.tools.length === 0) return undefined;
  const tools = body.tools
    .filter((tool) => tool?.name)
    .map((tool) => ({
      type: 'function',
      function: {
        name: tool.name,
        description: (tool.description || '').slice(0, 1024),
        parameters: tool.input_schema ?? { type: 'object', properties: {} },
      },
    }));
  return tools.length ? tools : undefined;
}

export function toolChoiceToOpenAI(choice) {
  if (!choice) return undefined;
  switch (choice.type) {
    case 'auto':
      return 'auto';
    case 'any':
      return 'required';
    case 'none':
      return 'none';
    case 'tool':
      return { type: 'function', function: { name: choice.name } };
    default:
      return undefined;
  }
}

/**
 * Build the OpenAI payload for a fallback call.
 * `max_tokens` is capped because Claude Code asks for very large budgets that
 * some NIM endpoints reject outright.
 */
export function buildNvidiaPayload(body, { model, stream, enableTools = true }) {
  const payload = {
    model,
    messages: messagesToOpenAI(body),
    max_tokens: Math.min(Number(body.max_tokens) || 4096, 32_768),
    stream,
    chat_template_kwargs: { enable_thinking: false },
  };
  if (typeof body.temperature === 'number') payload.temperature = body.temperature;
  if (typeof body.top_p === 'number') payload.top_p = body.top_p;
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length) payload.stop = body.stop_sequences;

  const tools = enableTools ? toolsToOpenAI(body) : undefined;
  if (tools) {
    payload.tools = tools;
    const choice = toolChoiceToOpenAI(body.tool_choice);
    if (choice) payload.tool_choice = choice;
  }
  return payload;
}

/* ------------------------------------------------------------------ */
/* response: OpenAI -> Anthropic                                       */
/* ------------------------------------------------------------------ */

export function toAnthropicMessage(json, reportedModel) {
  const choice = json?.choices?.[0] ?? {};
  const message = choice.message ?? {};
  const content = [];

  const text = typeof message.content === 'string' ? message.content : '';
  if (text.trim()) content.push({ type: 'text', text });

  for (const call of message.tool_calls ?? []) {
    let input = {};
    try {
      input = call.function?.arguments ? JSON.parse(call.function.arguments) : {};
    } catch {
      input = { _raw: call.function?.arguments ?? '' };
    }
    content.push({
      type: 'tool_use',
      id: call.id || `toolu_${randomUUID()}`,
      name: call.function?.name ?? 'unknown',
      input,
    });
  }

  if (content.length === 0) content.push({ type: 'text', text: '' });

  return {
    id: `msg_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
    type: 'message',
    role: 'assistant',
    model: reportedModel,
    content,
    stop_reason: STOP_REASON[choice.finish_reason] ?? 'end_turn',
    stop_sequence: null,
    usage: {
      input_tokens: json?.usage?.prompt_tokens ?? 0,
      output_tokens: json?.usage?.completion_tokens ?? 0,
    },
  };
}

/** Does this Anthropic response mean "out of quota" rather than "bad request"? */
export function isLimitError(status, text) {
  if ([402, 429, 529].includes(status)) return true;
  if (status >= 500) return true;
  return /usage limit|credit balance|quota|rate.?limit|overloaded|insufficient/i.test(text || '');
}
