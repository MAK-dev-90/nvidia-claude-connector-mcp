#!/usr/bin/env node
/**
 * End-to-end tests for the remote connector (worker/src/index.js).
 *
 * Runs the Worker's fetch handler directly — same code Cloudflare deploys —
 * with an in-memory KV, and walks the whole OAuth handshake a Claude
 * connector performs:
 *
 *   discovery → dynamic registration → authorize page → key submission →
 *   redirect with code → PKCE token exchange → MCP initialize → tools/call
 *
 * Key validation and live tool calls need NVIDIA_TEST_KEY; without it those
 * steps are skipped and everything else still runs.
 */

import { createHash, randomBytes } from 'node:crypto';
import worker from '../src/index.js';
import { createEnv } from '../dev-server.mjs';

const NVIDIA_KEY = process.env.NVIDIA_TEST_KEY || '';
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}
function skip(name, why) {
  checks.push({ name, ok: true });
  console.log(`SKIP  ${name} — ${why}`);
}

const env = createEnv('test-secret-for-suite');
const ORIGIN = 'https://connector.example';

const call = (path, init = {}) => worker.fetch(new Request(`${ORIGIN}${path}`, { redirect: 'manual', ...init }), env);

const b64url = (buffer) => Buffer.from(buffer).toString('base64url');
const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
};

const form = (fields) =>
  new Request(`${ORIGIN}/authorize`, {
    method: 'POST',
    body: new URLSearchParams(fields),
    redirect: 'manual',
  });

/* ---------------- discovery ---------------- */

{
  const metadata = await (await call('/.well-known/oauth-protected-resource')).json();
  check('protected-resource metadata', metadata.resource === `${ORIGIN}/mcp` && metadata.authorization_servers?.[0] === ORIGIN, metadata.resource);

  const as = await (await call('/.well-known/oauth-authorization-server')).json();
  check(
    'authorization-server metadata',
    as.authorization_endpoint === `${ORIGIN}/authorize` &&
      as.token_endpoint === `${ORIGIN}/token` &&
      as.registration_endpoint === `${ORIGIN}/register` &&
      as.code_challenge_methods_supported?.includes('S256'),
  );
}

/* ---------------- dynamic client registration ---------------- */

const client = await (await call('/register', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ client_name: 'Claude', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' }),
})).json();
check('registration returns a client id', typeof client.client_id === 'string' && client.client_id.length > 10);
check('registration pins redirect uris', client.redirect_uris?.[0] === REDIRECT);

const { verifier, challenge } = pkce();
const authorizeQuery = new URLSearchParams({
  client_id: client.client_id,
  redirect_uri: REDIRECT,
  response_type: 'code',
  state: 'state-123',
  code_challenge: challenge,
  code_challenge_method: 'S256',
});

/* ---------------- authorize page ---------------- */

{
  const response = await call(`/authorize?${authorizeQuery}`);
  const html = await response.text();
  check('authorize page renders a key form', response.status === 200 && html.includes('name="nvidia_key"') && html.includes('type="password"'));
  check('authorize page names the client', html.includes('Claude'));
  check('start page carries MAK branding', html.includes('by MAK'));
}

/* ---------------- bad key is rejected at the form ---------------- */

{
  if (!NVIDIA_KEY) {
    skip('invalid key is refused', 'no NVIDIA_TEST_KEY');
  } else {
    const response = await worker.fetch(
      form({ ...Object.fromEntries(authorizeQuery), nvidia_key: 'nvapi-not-a-real-key' }),
      env,
    );
    const location = response.headers.get('location') ?? '';
    check('invalid key is refused', response.status === 302 && location.includes('error_message'), location.slice(0, 70));
  }
}

/* ---------------- good key -> code ---------------- */

let code = null;
if (!NVIDIA_KEY) {
  skip('valid key redirects with a code', 'no NVIDIA_TEST_KEY');
  skip('code is bound to PKCE', 'no NVIDIA_TEST_KEY');
} else {
  const response = await worker.fetch(form({ ...Object.fromEntries(authorizeQuery), nvidia_key: NVIDIA_KEY }), env);
  const location = response.headers.get('location') ?? '';
  const target = new URL(location);
  code = target.searchParams.get('code');
  check('valid key redirects with a code', response.status === 302 && Boolean(code), target.origin + target.pathname);
  check('state is preserved', target.searchParams.get('state') === 'state-123');
}

/* ---------------- token exchange ---------------- */

const tokenRequest = (fields) =>
  worker.fetch(
    new Request(`${ORIGIN}/token`, { method: 'POST', body: new URLSearchParams(fields), redirect: 'manual' }),
    env,
  );

let accessToken = null;
let refreshToken = null;

if (!code) {
  skip('token exchange issues tokens', 'no code from the previous step');
} else {
  {
    const response = await tokenRequest({
      grant_type: 'authorization_code',
      code: 'not-a-code',
      code_verifier: verifier,
      client_id: client.client_id,
      redirect_uri: REDIRECT,
    });
    check('unknown code is rejected', response.status === 400);
  }

  {
    const response = await tokenRequest({
      grant_type: 'authorization_code',
      code,
      code_verifier: 'wrong-verifier',
      client_id: client.client_id,
      redirect_uri: REDIRECT,
    });
    const body = await response.json();
    check('wrong PKCE verifier is rejected', response.status === 400 && body.error === 'invalid_grant', body.error);
  }

  // Re-issue a code by authorising again: the first code is consumed on failure-free exchange only.
  const retry = await worker.fetch(form({ ...Object.fromEntries(authorizeQuery), nvidia_key: NVIDIA_KEY }), env);
  const retryCode = new URL(retry.headers.get('location') ?? `${ORIGIN}/`).searchParams.get('code');

  const response = await tokenRequest({
    grant_type: 'authorization_code',
    code: retryCode,
    code_verifier: verifier,
    client_id: client.client_id,
    redirect_uri: REDIRECT,
  });
  const tokens = await response.json();
  accessToken = tokens.access_token;
  refreshToken = tokens.refresh_token;
  check('token exchange issues tokens', response.status === 200 && Boolean(accessToken) && Boolean(refreshToken), `expires_in=${tokens.expires_in}`);
  check('token type is Bearer', tokens.token_type === 'Bearer');
}

/* ---------------- MCP endpoint ---------------- */

const mcp = (body, token) =>
  worker.fetch(
    new Request(`${ORIGIN}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    }),
    env,
  );

{
  const response = await mcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  const header = response.headers.get('www-authenticate') ?? '';
  check('unauthenticated /mcp is a 401', response.status === 401);
  check('401 advertises the resource metadata', header.includes('resource_metadata='), header.slice(0, 70));
}

if (!accessToken) {
  skip('initialize returns server info', 'no access token');
  skip('tools/list exposes three tools', 'no access token');
  skip('notification is acknowledged with 202', 'no access token');
  skip('GET /mcp is refused', 'no access token');
  skip('nvidia_ask works with the stored key', 'no access token');
  skip('refresh token mints a working access token', 'no access token');
} else {
  {
    const body = await (await mcp({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2025-06-18' } }, accessToken)).json();
    check('initialize returns server info', body.result?.serverInfo?.name === 'nvidia-claude-connector' && body.result?.protocolVersion === '2025-06-18', body.result?.serverInfo?.name);
  }

  {
    const body = await (await mcp({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, accessToken)).json();
    const names = (body.result?.tools ?? []).map((tool) => tool.name);
    check('tools/list exposes three tools', names.length === 3, names.join(', '));
  }

  {
    const response = await mcp({ jsonrpc: '2.0', method: 'notifications/initialized' }, accessToken);
    check('notification is acknowledged with 202', response.status === 202, `status=${response.status}`);
  }

  {
    const response = await worker.fetch(new Request(`${ORIGIN}/mcp`, { headers: { authorization: `Bearer ${accessToken}` } }), env);
    check('GET /mcp is refused', response.status === 405);
  }

  {
    const body = await (await mcp({ jsonrpc: '2.0', id: 4, method: 'bogus/method' }, accessToken)).json();
    check('unknown method returns -32601', body.error?.code === -32601);
  }

  if (!NVIDIA_KEY) {
    skip('nvidia_ask works with the stored key', 'no NVIDIA_TEST_KEY');
  } else {
    const body = await (
      await mcp(
        { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'nvidia_ask', arguments: { prompt: 'Reply with exactly one word: PONG', max_tokens: 32 } } },
        accessToken,
      )
    ).json();
    const text = body.result?.content?.[0]?.text ?? '';
    check('nvidia_ask works with the stored key', body.result?.isError === false && /PONG/i.test(text), JSON.stringify(text.slice(0, 40)));
  }

  {
    const response = await tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: client.client_id });
    const refreshed = await response.json();
    check('refresh token mints a working access token', response.status === 200 && typeof refreshed.access_token === 'string', `expires_in=${refreshed.expires_in}`);
  }
}

/* ---------------- hardening ---------------- */

{
  const response = await worker.fetch(new Request(`${ORIGIN}/mcp`, { method: 'POST', headers: { authorization: 'Bearer nonsense' }, body: '{}' }), env);
  check('forged bearer token is refused', response.status === 401);
}

{
  const response = await call('/authorize?client_id=unknown&redirect_uri=' + encodeURIComponent(REDIRECT));
  check('unregistered client is refused', response.status === 400);
}

{
  const values = env.KEYS._entries().map(([, value]) => String(value));
  check(
    'KV never holds the raw NVIDIA key',
    values.every((value) => !value.includes('nvapi-')),
    `${values.length} KV records, none contain the key`,
  );
  check('unknown route is a 404', (await call('/nope')).status === 404);
}

const failed = checks.filter((entry) => !entry.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
process.exit(failed.length === 0 ? 0 : 1);
