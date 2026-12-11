/**
 * nvidia-claude-connector — remote MCP connector for Claude (Cloudflare Worker).
 *
 * Why this exists: claude.ai "Connectors" and Claude Desktop's remote
 * connectors only accept an HTTPS MCP endpoint guarded by OAuth. A local stdio
 * server cannot be added there. This Worker is that endpoint.
 *
 * Flow:
 *   1. Claude discovers  /.well-known/oauth-protected-resource
 *   2. registers itself  POST /register            (dynamic client registration)
 *   3. sends the user to GET /authorize            -> page asking for the NVIDIA key
 *   4. the page validates the key against NVIDIA and redirects with ?code=
 *   5. Claude trades the code POST /token          (PKCE S256, refresh supported)
 *   6. Claude calls      POST /mcp                 with that user's key
 *
 * Each visitor's NVIDIA key is encrypted (AES-GCM, key derived from the
 * SECRET binding) before it touches KV, and is only decrypted to make that
 * user's requests. Tokens and codes are stored hashed, never in plain text.
 */

const KV = 'KEYS';

const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const PREFERRED_PROTOCOL = '2025-06-18';

const ACCESS_TOKEN_TTL = 8 * 3600; // seconds
const REFRESH_TOKEN_TTL = 30 * 24 * 3600;
const CODE_TTL = 300;
const CLIENT_TTL = 30 * 24 * 3600;

const DEFAULT_MODEL = 'nvidia/nemotron-3-ultra-550b-a55b';
const NVIDIA_BASE = 'https://integrate.api.nvidia.com/v1';

/* ------------------------------------------------------------------ */
/* small utils                                                         */
/* ------------------------------------------------------------------ */

const encoder = new TextEncoder();

const b64url = (bytes) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

const fromB64url = (text) => {
  const padded = text.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(text.length / 4) * 4, '=');
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
};

const randomToken = (bytes = 32) => b64url(crypto.getRandomValues(new Uint8Array(bytes)));

async function sha256(text) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)));
}

const hashToken = async (token) => b64url(await sha256(token));

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}

/* ---------------- key encryption ---------------- */

async function cryptoKey(secret) {
  if (!secret) throw new Error('The SECRET binding is missing — run `wrangler secret put SECRET`.');
  const digest = await sha256(secret);
  return crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

async function encryptSecret(plain, secret) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await cryptoKey(secret);
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(plain));
  return b64url(new Uint8Array([...iv, ...new Uint8Array(cipher)]));
}

async function decryptSecret(packed, secret) {
  const raw = fromB64url(packed);
  const iv = raw.slice(0, 12);
  const data = raw.slice(12);
  const key = await cryptoKey(secret);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, data);
  return new TextDecoder().decode(plain);
}

/* ---------------- storage helpers ---------------- */

const put = (env, key, value, ttl) =>
  env[KV].put(key, typeof value === 'string' ? value : JSON.stringify(value), ttl ? { expirationTtl: ttl } : undefined);

const getJson = async (env, key) => {
  const raw = await env[KV].get(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
};

/* ------------------------------------------------------------------ */
/* NVIDIA calls (per-user key)                                         */
/* ------------------------------------------------------------------ */

async function nvidiaChat(key, payload) {
  const models = [payload.model || DEFAULT_MODEL, 'moonshotai/kimi-k3.1-pro', 'z-ai/glm-5.3-flash'].filter(
    (model, index, all) => all.indexOf(model) === index,
  );

  let lastError = 'no model tried';
  for (const model of models) {
    const response = await fetch(`${NVIDIA_BASE}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ ...payload, model, stream: false, chat_template_kwargs: { enable_thinking: false } }),
    });

    if (response.ok) {
      const json = await response.json();
      return { json, model };
    }

    const detail = (await response.text().catch(() => '')).slice(0, 300);
    lastError = `HTTP ${response.status}: ${detail}`;
    if (![429, 500, 502, 503, 504].includes(response.status)) break;
  }
  throw new Error(lastError);
}

/**
 * NVIDIA's /v1/models answers 200 even for an invalid key, so it cannot be used
 * to validate one. A one-token completion is the cheapest honest check.
 */
async function validateKey(key) {
  let lastStatus = 0;
  for (const model of [DEFAULT_MODEL, 'moonshotai/kimi-k3.1-pro', 'z-ai/glm-5.3-flash']) {
    const response = await fetch(`${NVIDIA_BASE}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 1,
        stream: false,
      }),
    });
    if (response.ok) return true;
    lastStatus = response.status;
    if (response.status === 401 || response.status === 403) return false;
  }
  throw new Error(`HTTP ${lastStatus}`);
}

async function nvidiaModels(key) {
  const response = await fetch(`${NVIDIA_BASE}/models`, {
    headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}: key rejected`);
  const json = await response.json();
  return (json?.data ?? []).map((model) => model?.id).filter(Boolean).sort();
}

/* ------------------------------------------------------------------ */
/* tools                                                               */
/* ------------------------------------------------------------------ */

const MODEL_ARG = {
  type: 'string',
  description: `Model id, e.g. ${DEFAULT_MODEL}, moonshotai/kimi-k3.1-pro, z-ai/glm-5.3-flash. Call nvidia_models for the live list.`,
};

const TOOLS = [
  {
    name: 'nvidia_ask',
    description:
      'Send one prompt to a model hosted by NVIDIA and return its answer. Use it to offload work that would ' +
      'otherwise spend Claude usage: summarising long text, drafting, bulk extraction, translation, code review, ' +
      'or a second opinion from a different model family. Generation happens on NVIDIA with the key this ' +
      'connection was created with.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Full task. Include all context — the NVIDIA model cannot see this conversation.' },
        system: { type: 'string', description: 'Optional system prompt.' },
        model: MODEL_ARG,
        temperature: { type: 'number', description: '0–2. Lower is more deterministic.' },
        max_tokens: { type: 'integer', description: 'Generation budget, default 2048.' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'nvidia_chat',
    description: 'Like nvidia_ask but takes an explicit messages array, for handing over a multi-turn exchange intact.',
    inputSchema: {
      type: 'object',
      properties: {
        messages: {
          type: 'array',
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
        temperature: { type: 'number' },
        max_tokens: { type: 'integer' },
      },
      required: ['messages'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'nvidia_models',
    description: 'List the model ids the connected NVIDIA key can use.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
];

async function callTool(nvidiaKey, name, args = {}) {
  if (name === 'nvidia_ask') {
    const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
    if (!prompt) throw new Error('`prompt` is required and must be a non-empty string.');

    const messages = [];
    if (typeof args.system === 'string' && args.system.trim()) messages.push({ role: 'system', content: args.system });
    messages.push({ role: 'user', content: prompt });

    const { json, model } = await nvidiaChat(nvidiaKey, {
      messages,
      max_tokens: Number.isFinite(args.max_tokens) ? args.max_tokens : 2048,
      ...(typeof args.model === 'string' ? { model: args.model } : {}),
      ...(Number.isFinite(args.temperature) ? { temperature: args.temperature } : {}),
    });
    return { text: answerOf(json), meta: { model, usage: json?.usage ?? null } };
  }

  if (name === 'nvidia_chat') {
    if (!Array.isArray(args.messages) || args.messages.length === 0) {
      throw new Error('`messages` must be a non-empty array of { role, content }.');
    }
    const messages = args.messages.map((message, index) => {
      if (!['system', 'user', 'assistant'].includes(message?.role)) throw new Error(`messages[${index}].role is invalid.`);
      if (typeof message.content !== 'string' || !message.content.trim()) throw new Error(`messages[${index}].content is empty.`);
      return { role: message.role, content: message.content };
    });

    const { json, model } = await nvidiaChat(nvidiaKey, {
      messages,
      max_tokens: Number.isFinite(args.max_tokens) ? args.max_tokens : 2048,
      ...(typeof args.model === 'string' ? { model: args.model } : {}),
      ...(Number.isFinite(args.temperature) ? { temperature: args.temperature } : {}),
    });
    return { text: answerOf(json), meta: { model, usage: json?.usage ?? null } };
  }

  if (name === 'nvidia_models') {
    const ids = await nvidiaModels(nvidiaKey);
    if (ids.length === 0) throw new Error('This key can reach no models.');
    return { text: `${ids.length} models available:\n\n${ids.map((id) => `- ${id}`).join('\n')}`, meta: { count: ids.length } };
  }

  throw new Error(`Unknown tool: ${name}`);
}

function answerOf(json) {
  const choice = json?.choices?.[0] ?? {};
  const message = choice.message ?? {};
  const content = typeof message.content === 'string' ? message.content.trim() : '';
  const reasoning = typeof message.reasoning_content === 'string' ? message.reasoning_content.trim() : '';
  if (content) return content;
  if (reasoning) return `(reasoning only — raise max_tokens)\n\n${reasoning}`;
  throw new Error(`Empty answer (finish_reason: ${choice.finish_reason ?? 'unknown'}). Try a larger max_tokens.`);
}

/* ------------------------------------------------------------------ */
/* HTML                                                                */
/* ------------------------------------------------------------------ */

const SHELL_CSS = `
  :root{color-scheme:light;--bg:#ffffff;--surface:#f6f8f5;--line:#e2e7e0;--text:#131a13;--muted:#5a655c;
        --accent:#3d7a00;--accent-soft:#eef7e2;--danger:#a4262c}
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;background:var(--bg);color:var(--text);
       font:15px/1.6 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;
       display:flex;align-items:center;justify-content:center;padding:28px 18px}
  .card{width:100%;max-width:460px;border:1px solid var(--line);border-radius:16px;padding:26px;
        box-shadow:0 1px 2px rgba(16,24,16,.04),0 12px 32px -18px rgba(16,24,16,.18)}
  .brand{display:flex;align-items:center;gap:9px;font-size:13px;font-weight:600;letter-spacing:.04em;
         text-transform:uppercase;color:var(--muted);margin-bottom:16px}
  .dot{width:9px;height:9px;border-radius:50%;background:var(--accent);box-shadow:0 0 0 4px var(--accent-soft)}
  h1{font-size:21px;line-height:1.25;margin:0 0 8px;font-weight:650}
  p.lede{margin:0 0 20px;color:var(--muted);font-size:14px}
  label{display:block;font-size:12.5px;font-weight:600;margin:0 0 6px}
  input,select,textarea{width:100%;padding:10px 12px;border:1px solid var(--line);border-radius:10px;
        font:inherit;color:inherit;background:#fff;outline:none}
  input:focus,select:focus,textarea:focus{border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-soft)}
  .hint{font-size:12px;color:var(--muted);margin:6px 0 0}
  .hint a{color:var(--accent)}
  button{margin-top:18px;width:100%;padding:11px 14px;border:0;border-radius:10px;cursor:pointer;
         background:var(--accent);color:#fff;font:inherit;font-weight:600}
  button:hover{filter:brightness(1.06)}
  .err{margin:0 0 16px;padding:10px 12px;border-radius:10px;background:#fdecec;color:var(--danger);
       border:1px solid #f6d5d5;font-size:13px}
  .foot{margin-top:18px;padding-top:14px;border-top:1px solid var(--line);font-size:12px;color:var(--muted);
        display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap}
  .foot a{color:var(--accent);text-decoration:none}
  .foot a:hover{text-decoration:underline}
`;

function authorizePage({ clientName, params, error }) {
  const hidden = Object.entries(params)
    .map(([key, value]) => `<input type="hidden" name="${escapeHtml(key)}" value="${escapeHtml(value)}">`)
    .join('');

  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect NVIDIA to Claude</title><style>${SHELL_CSS}</style></head>
<body><div class="card">
  <div class="brand"><span class="dot"></span>NVIDIA &middot; Claude connector</div>
  <h1>Connect your NVIDIA account</h1>
  <p class="lede">${escapeHtml(clientName)} is asking to use NVIDIA-hosted models on your behalf.
  Paste an NVIDIA API key to allow it. The key is encrypted, used only for your requests, and can be
  revoked by deleting it at build.nvidia.com.</p>
  ${error ? `<p class="err">${escapeHtml(error)}</p>` : ''}
  <form method="post" action="/authorize">
    ${hidden}
    <label for="nvidia_key">NVIDIA API key</label>
    <input id="nvidia_key" name="nvidia_key" type="password" required autocomplete="off"
           spellcheck="false" placeholder="nvapi-..." value="">
    <p class="hint">Free keys: <a href="https://build.nvidia.com" target="_blank" rel="noreferrer">build.nvidia.com</a>.
    Make a dedicated key so you can revoke this connection on its own.</p>
    <button type="submit">Connect and continue</button>
  </form>
  <div class="foot"><span>by MAK</span><span><a href="https://github.com/MAK-dev-90" target="_blank" rel="noreferrer">GitHub</a></span></div>
</div></body></html>`;
}

function messagePage(title, body, status = 200) {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title><style>${SHELL_CSS}</style></head>
<body><div class="card"><div class="brand"><span class="dot"></span>NVIDIA &middot; Claude connector</div>
<h1>${escapeHtml(title)}</h1><p class="lede">${body}</p>
<div class="foot"><span>by MAK</span><span>eng.moustafa.it@gmail.com</span></div></div></body></html>`,
    { status, headers: { 'content-type': 'text/html; charset=utf-8' } },
  );
}

/* ------------------------------------------------------------------ */
/* OAuth endpoints                                                     */
/* ------------------------------------------------------------------ */

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers },
  });

const oauthError = (error, description, status = 400) => json({ error, error_description: description }, status);

async function handleRegister(request, env) {
  let meta = {};
  try {
    meta = await request.json();
  } catch {
    /* DCR bodies are optional */
  }
  const clientId = randomToken(16);
  const redirectUris = Array.isArray(meta.redirect_uris) ? meta.redirect_uris.filter((uri) => typeof uri === 'string') : [];
  if (redirectUris.length === 0) return oauthError('invalid_client_metadata', 'redirect_uris is required');

  const client = {
    client_id: clientId,
    client_name: typeof meta.client_name === 'string' ? meta.client_name.slice(0, 100) : 'Claude',
    redirect_uris: redirectUris,
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  };
  await put(env, `c:${clientId}`, client, CLIENT_TTL);
  return json(client, 201);
}

async function handleAuthorizeGet(request, env, url) {
  const params = Object.fromEntries(url.searchParams);
  const client = await getJson(env, `c:${params.client_id}`);
  if (!client) {
    return messagePage(
      'Unknown client',
      'This connection was not registered with this server. Remove it in Claude and add the connector again.',
      400,
    );
  }
  if (!client.redirect_uris.includes(params.redirect_uri)) {
    return messagePage('Invalid redirect', 'The redirect URI does not match the registered client.', 400);
  }
  return new Response(
    authorizePage({ clientName: client.client_name, params, error: url.searchParams.get('error_message') }),
    { headers: { 'content-type': 'text/html; charset=utf-8' } },
  );
}

async function handleAuthorizePost(request, env, origin) {
  const form = await request.formData();
  const params = Object.fromEntries([...form.entries()].filter(([key]) => key !== 'nvidia_key'));
  const nvidiaKey = String(form.get('nvidia_key') ?? '').trim();

  const client = await getJson(env, `c:${params.client_id}`);
  if (!client || !client.redirect_uris.includes(params.redirect_uri)) {
    return messagePage('Invalid request', 'Unknown client or redirect URI.', 400);
  }

  const redirectTo = (query) => {
    const target = new URL(params.redirect_uri);
    for (const [key, value] of Object.entries(query)) if (value !== undefined) target.searchParams.set(key, value);
    return Response.redirect(target.toString(), 302);
  };

  if (!nvidiaKey) {
    const back = new URLSearchParams({ ...params, error_message: 'Enter your NVIDIA API key to continue.' });
    return Response.redirect(`${origin}/authorize?${back}`, 302);
  }

  // Validate before storing: a bad key must fail here, not inside Claude.
  try {
    if (!(await validateKey(nvidiaKey))) {
      throw new Error('the key was rejected by NVIDIA');
    }
  } catch (error) {
    const back = new URLSearchParams({
      ...params,
      error_message: `That key did not work (${error.message}). Check it at build.nvidia.com.`,
    });
    return Response.redirect(`${origin}/authorize?${back}`, 302);
  }

  const ref = randomToken(16);
  await put(env, `k:${ref}`, await encryptSecret(nvidiaKey, env.SECRET));

  const code = randomToken(32);
  await put(
    env,
    `code:${await hashToken(code)}`,
    {
      ref,
      clientId: client.client_id,
      redirectUri: params.redirect_uri,
      challenge: params.code_challenge ?? null,
      method: params.code_challenge_method ?? 'plain',
      scope: params.scope ?? null,
    },
    CODE_TTL,
  );

  return redirectTo({ code, state: params.state });
}

async function handleToken(request, env) {
  const form = await request.formData();
  const grantType = form.get('grant_type');

  if (grantType === 'authorization_code') {
    const code = String(form.get('code') ?? '');
    const verifier = String(form.get('code_verifier') ?? '');
    const record = await getJson(env, `code:${await hashToken(code)}`);
    if (!record) return oauthError('invalid_grant', 'Code is invalid or expired.');

    await env[KV].delete(`code:${await hashToken(code)}`);

    if (record.challenge) {
      const computed =
        record.method === 'S256' ? b64url(await sha256(verifier)) : verifier;
      if (computed !== record.challenge) return oauthError('invalid_grant', 'PKCE verification failed.');
    }

    return issueTokens(env, record.ref, record.scope);
  }

  if (grantType === 'refresh_token') {
    const token = String(form.get('refresh_token') ?? '');
    const record = await getJson(env, `rt:${await hashToken(token)}`);
    if (!record) return oauthError('invalid_grant', 'Refresh token is invalid or expired.');
    return issueTokens(env, record.ref, record.scope);
  }

  return oauthError('unsupported_grant_type', 'Use authorization_code or refresh_token.');
}

async function issueTokens(env, ref, scope) {
  const accessToken = randomToken(32);
  const refreshToken = randomToken(32);

  await put(env, `t:${await hashToken(accessToken)}`, { ref, scope }, ACCESS_TOKEN_TTL);
  await put(env, `rt:${await hashToken(refreshToken)}`, { ref, scope }, REFRESH_TOKEN_TTL);

  return json({
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: ACCESS_TOKEN_TTL,
    refresh_token: refreshToken,
    scope: scope ?? undefined,
  });
}

/* ------------------------------------------------------------------ */
/* MCP endpoint                                                        */
/* ------------------------------------------------------------------ */

async function authenticate(request, env) {
  const header = request.headers.get('authorization') ?? '';
  const token = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
  if (!token) return null;

  const record = await getJson(env, `t:${await hashToken(token)}`);
  if (!record) return null;

  const packed = await env[KV].get(`k:${record.ref}`);
  if (!packed) return null;

  try {
    return { nvidiaKey: await decryptSecret(packed, env.SECRET), ref: record.ref };
  } catch {
    return null;
  }
}

async function handleMcp(request, env, origin) {
  const session = await authenticate(request, env);
  if (!session) {
    return json(
      { error: 'invalid_token' },
      401,
      { 'www-authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"` },
    );
  }

  let message;
  try {
    message = await request.json();
  } catch {
    return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400);
  }

  // Notifications carry no id: acknowledge without inventing a response.
  if (message?.id === undefined || message?.id === null) {
    return new Response(null, { status: 202 });
  }

  const { id, method, params } = message;
  const reply = (result) => json({ jsonrpc: '2.0', id, result });
  const fail = (code, msg) => json({ jsonrpc: '2.0', id, error: { code, message: msg } });

  switch (method) {
    case 'initialize': {
      const requested = params?.protocolVersion;
      return reply({
        protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PREFERRED_PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'nvidia-claude-connector', version: '0.1.0' },
        instructions:
          'These tools call models hosted by NVIDIA using the API key this connection was authorised with. ' +
          'Use nvidia_ask to delegate self-contained work (summaries, drafts, translations, bulk extraction, ' +
          'code review) so it spends no Claude usage, or for a second opinion. Include all needed context: ' +
          `the NVIDIA model cannot see this conversation. Default model: ${DEFAULT_MODEL}.`,
      });
    }

    case 'ping':
      return reply({});

    case 'tools/list':
      return reply({ tools: TOOLS });

    case 'tools/call': {
      try {
        const { text, meta } = await callTool(session.nvidiaKey, params?.name, params?.arguments ?? {});
        return reply({ content: [{ type: 'text', text }], structuredContent: { text, ...meta }, isError: false });
      } catch (error) {
        return reply({ content: [{ type: 'text', text: String(error?.message ?? error) }], isError: true });
      }
    }

    case 'resources/list':
      return reply({ resources: [] });

    case 'prompts/list':
      return reply({ prompts: [] });

    default:
      return fail(-32601, `Method not found: ${method}`);
  }
}

/* ------------------------------------------------------------------ */
/* router                                                              */
/* ------------------------------------------------------------------ */

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = url.origin;
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (!env.SECRET && !path.startsWith('/.well-known')) {
      return messagePage(
        'Server not configured',
        'The <code>SECRET</code> binding is missing. Run <code>wrangler secret put SECRET</code> and redeploy.',
        500,
      );
    }

    switch (`${request.method} ${path}`) {
      case 'GET /':
        return Response.redirect(`${origin}/.well-known/oauth-protected-resource`, 302);

      case 'GET /.well-known/oauth-protected-resource':
      case 'GET /.well-known/oauth-protected-resource/mcp':
        return json({
          resource: `${origin}/mcp`,
          authorization_servers: [origin],
          bearer_methods_supported: ['header'],
          resource_name: 'nvidia-claude-connector',
        });

      case 'GET /.well-known/oauth-authorization-server':
        return json({
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256', 'plain'],
          token_endpoint_auth_methods_supported: ['none'],
          scopes_supported: ['nvidia'],
        });

      case 'POST /register':
        return handleRegister(request, env);

      case 'GET /authorize':
        return handleAuthorizeGet(request, env, url);

      case 'POST /authorize':
        return handleAuthorizePost(request, env, origin);

      case 'POST /token':
        return handleToken(request, env);

      case 'POST /mcp':
        return handleMcp(request, env, origin);

      case 'GET /mcp':
        // No server-initiated stream; POST-only is compliant for a stateless server.
        return json({ error: 'method_not_allowed' }, 405, { allow: 'POST' });

      case 'GET /health':
        return json({ ok: true, service: 'nvidia-claude-connector', kv: Boolean(env[KV]) });

      default:
        return json({ error: 'not_found', path }, 404);
    }
  },
};
