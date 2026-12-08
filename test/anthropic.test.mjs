#!/usr/bin/env node
/**
 * Unit tests for the Anthropic ⇄ OpenAI translation layer.
 * No network, no credentials — fast and deterministic.
 */

import {
  buildNvidiaPayload,
  isLimitError,
  messagesToOpenAI,
  toAnthropicMessage,
  toolChoiceToOpenAI,
} from '../lib/anthropic.mjs';

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

/* ---------------- system + plain messages ---------------- */

{
  const messages = messagesToOpenAI({
    system: [{ type: 'text', text: 'Be brief.' }, { type: 'text', text: 'Be exact.' }],
    messages: [{ role: 'user', content: 'hi' }],
  });
  check('system blocks join into one system message', messages[0].role === 'system' && messages[0].content === 'Be brief.\nBe exact.');
  check('plain user message passes through', messages[1].role === 'user' && messages[1].content === 'hi');
}

/* ---------------- assistant tool_use -> tool_calls ---------------- */

{
  const messages = messagesToOpenAI({
    messages: [
      { role: 'user', content: 'weather?' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Checking.' },
          { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: { city: 'Riyadh' } },
        ],
      },
    ],
  });
  const assistant = messages.at(-1);
  check('assistant tool_use becomes tool_calls', assistant.tool_calls?.length === 1 && assistant.tool_calls[0].function.name === 'get_weather');
  check('tool input is JSON-encoded arguments', JSON.parse(assistant.tool_calls[0].function.arguments).city === 'Riyadh');
  check('assistant text preserved alongside tools', assistant.content === 'Checking.');
}

/* ---------------- tool_result -> role:tool ordering ---------------- */

{
  const messages = messagesToOpenAI({
    messages: [
      { role: 'user', content: 'weather?' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: { city: 'Riyadh' } }] },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_1', content: '41C' },
          { type: 'text', text: 'thanks, and tomorrow?' },
        ],
      },
    ],
  });
  const toolMessage = messages.find((message) => message.role === 'tool');
  const last = messages.at(-1);
  check('tool_result becomes role:tool with matching id', toolMessage?.tool_call_id === 'toolu_1' && toolMessage?.content === '41C');
  check('tool message precedes the user text', messages.indexOf(toolMessage) < messages.lastIndexOf(last));
  check('surrounding user text kept as a user message', last.role === 'user' && last.content === 'thanks, and tomorrow?');
}

/* ---------------- tools / tool_choice ---------------- */

{
  const payload = buildNvidiaPayload(
    {
      model: 'claude-opus-5',
      max_tokens: 100,
      stream: true,
      tools: [{ name: 'read_file', description: 'read', input_schema: { type: 'object', properties: {} } }],
      tool_choice: { type: 'any' },
      messages: [{ role: 'user', content: 'go' }],
    },
    { model: 'nvidia/nemotron-3-ultra-550b-a55b', stream: true },
  );
  check('tools map to OpenAI functions', payload.tools?.[0]?.function?.name === 'read_file');
  check('tool_choice any -> required', payload.tool_choice === 'required');
  check('huge max_tokens is capped', buildNvidiaPayload({ max_tokens: 999_999, messages: [] }, { model: 'm' }).max_tokens <= 32_768);
  check('reasoning disabled by default', payload.chat_template_kwargs.enable_thinking === false);
  check('forced tool choice maps to function', toolChoiceToOpenAI({ type: 'tool', name: 'x' }).function.name === 'x');
}

/* ---------------- response translation ---------------- */

{
  const message = toAnthropicMessage(
    {
      model: 'nvidia/x',
      choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [{ id: 'call_1', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }] } }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    },
    'claude-opus-5',
  );
  const toolUse = message.content.find((block) => block.type === 'tool_use');
  check('tool_calls become tool_use blocks', toolUse?.name === 'read_file' && toolUse?.input?.path === 'a.txt');
  check('tool stop reason is tool_use', message.stop_reason === 'tool_use');
  check('usage is carried over', message.usage.input_tokens === 10 && message.usage.output_tokens === 5);
  check('reported model is the requested one', message.model === 'claude-opus-5');
}

{
  const message = toAnthropicMessage({ choices: [{ finish_reason: 'stop', message: { content: 'done' } }] }, 'm');
  check('text answer becomes a text block', message.content[0].type === 'text' && message.content[0].text === 'done');
  check('length maps to max_tokens', toAnthropicMessage({ choices: [{ finish_reason: 'length', message: { content: 'x' } }] }, 'm').stop_reason === 'max_tokens');
  check('empty answer still yields a content array', Array.isArray(toAnthropicMessage({ choices: [] }, 'm').content));
}

/* ---------------- limit detection ---------------- */

{
  check('429 is a limit error', isLimitError(429, ''));
  check('402 is a limit error', isLimitError(402, ''));
  check('529 overload is a limit error', isLimitError(529, ''));
  check('usage-limit body is detected', isLimitError(400, 'You have reached your usage limit'));
  check('credit balance body is detected', isLimitError(403, 'Your credit balance is too low'));
  check('a malformed request is NOT a limit error', !isLimitError(400, 'max_tokens: field required'));
  check('auth failure is NOT a limit error', !isLimitError(401, 'invalid x-api-key'));
}

const failed = checks.filter((entry) => !entry.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
process.exit(failed.length === 0 ? 0 : 1);
