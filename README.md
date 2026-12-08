# nvidia-claude-connector

Use models hosted by **NVIDIA** (Nemotron, Kimi, Mistral, GLM, Gemma…) from **Claude**, in two
independent ways:

| | What it gives you | Where it works |
| --- | --- | --- |
| **MCP server** | Claude can call `nvidia_ask` / `nvidia_chat` / `nvidia_models` to hand off work | Any MCP client (Claude Code, Claude Desktop, others) |
| **Failover router** | Claude Code keeps running when your plan hits its limit | Claude Code only |

Zero dependencies. Node 20+.

> **Unofficial and independent.** This is a private, open-source project — not an official Anthropic or
> NVIDIA product. It is not affiliated with, endorsed by, sponsored by, or supported by Anthropic PBC or
> NVIDIA Corporation. "Claude" and "NVIDIA" are their trademarks, used only to describe what this software
> connects to. Neither company provides support for it, and no warranty of any kind is offered.

![Landing page](assets/preview.png)

Your key never leaves your machine except to NVIDIA — or, in connector mode, is stored encrypted on a
server you deploy.

---

## Quick start

| Goal | Route | You need |
| --- | --- | --- |
| Use it in Claude today, no install | [hosted connector](#connect-the-hosted-connector-no-install) | a Claude plan that includes connectors |
| Use it locally in Claude Code or Desktop | [local install](#install-and-connect-locally) | Node 20+ |
| Keep Claude Code working after the limit | [automatic failover](#use-automatic-failover-claude-code) | Node 20+ |
| Run your own connector | [deploy the Worker](#deploy-your-own-connector-remote-per-user-keys) | a free Cloudflare account |

### Connect the hosted connector (no install)

A live deployment runs at:

```
https://nvidia-claude-connector-mcp.mak-dev-90.workers.dev/mcp
```

1. In Claude: **Settings → Connectors → Add custom connector**
2. **Name:** `NVIDIA`
3. **Remote MCP server URL:** the address above — the `/mcp` suffix is required
4. Leave **Client ID** and **Client Secret** empty (the server registers itself), then **Add**
5. A page opens asking for your NVIDIA key — paste one from <https://build.nvidia.com>, then **Connect and continue**

The key is checked with a single one-token request, then stored AES-GCM encrypted and used only for
your own requests. Every visitor brings their own key; nothing is shared, and it can be revoked at
build.nvidia.com at any time.

Then see [Prompts that work](#prompts-that-work).

## Read this first: what is and isn't possible

**An MCP server cannot change which model Claude uses.** MCP is a tool protocol; the model behind a
chat is chosen by Anthropic. So the MCP server does not "switch Claude to NVIDIA" — it lets Claude
*delegate* a task to NVIDIA and get text back, which spends no Claude usage.

**Automatic switching is only possible in Claude Code**, because it's the only Claude surface that
honours `ANTHROPIC_BASE_URL`. The router exploits exactly that: it sits between Claude Code and
Anthropic, forwards normally while you have quota, and replays the request against NVIDIA when
Anthropic refuses with a usage/rate/credit error.

**The Claude Desktop app's chat window and claude.ai cannot be redirected.** No MCP server, proxy, or
extension can do it — the model runs server-side. If your goal is "when my Claude plan runs out, the
chat quietly keeps going", the achievable version is *Claude Code in a terminal*.

**Quality caveat:** a fallback answer from an open model is not Opus. Expect it to be decent for
reading, summarising, drafting, and simple edits; expect it to be weaker at long agentic chains.

---

## Install and connect locally

```sh
npx nvidia-claude-connector
```

It asks for your NVIDIA API key (get one free at <https://build.nvidia.com>), validates it against
the live API, stores it at `~/.config/nvidia-claude-connector/env` with mode `0600`, and optionally
registers the MCP server with Claude Code and Claude Desktop. The key is never written into a client
config file — clients launch the server, the server reads the key itself.

Non-interactive:

```sh
npx nvidia-claude-connector --key nvapi-... --yes
npx nvidia-claude-connector --check          # validate the stored key
npx nvidia-claude-connector --local          # register against this checkout, not npx
```

From a source checkout (before/without publishing):

```sh
git clone <this repo> && cd nvidia-claude-connector
npm link          # exposes nvidia-mcp, nvidia-failover, claude-nv, nvidia-claude-connector on PATH
nvidia-claude-connector
```

---

### Connect it in Claude Code

```sh
claude mcp add nvidia -- npx -y -p nvidia-claude-connector nvidia-mcp
```

Then in a session, `/mcp` should list `nvidia` with three tools. Claude will reach for them when you
say things like *"use nvidia to summarise this"* or *"ask another model to review this function"*.

### Connect it in Claude Desktop

Add to `claude_desktop_config.json` (macOS: `~/Library/Application Support/Claude/`, Windows:
`%APPDATA%\Claude\`, Linux: `~/.config/Claude/`), then restart the app:

```json
{
  "mcpServers": {
    "nvidia": {
      "command": "npx",
      "args": ["-y", "-p", "nvidia-claude-connector", "nvidia-mcp"]
    }
  }
}
```

No key needed in this file: the server reads `~/.config/nvidia-claude-connector/env`.

## Deploy your own connector (remote, per-user keys)

claude.ai **Connectors** only accept a remote HTTPS MCP endpoint guarded by OAuth — a local stdio
server cannot be added there. `worker/` is exactly that endpoint: a Cloudflare Worker that walks each
visitor through OAuth, shows them a page asking for **their own** NVIDIA API key, verifies it with a
single tiny request, then keeps an encrypted copy (AES-GCM, key derived from a secret you control) and
uses it only for that user's requests.

Deploy it — either route works, and the free tier is enough.

**A. One click** (after this repository is public):

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/MAK-dev-90/nvidia-claude-connector-mcp/tree/main/worker)

Cloudflare clones the repo, provisions the KV namespace, asks you for the `SECRET` value, and deploys.

**B. From a terminal:**

```sh
cd worker
npx wrangler login
npx wrangler kv namespace create KEYS      # put the printed id in wrangler.toml
npx wrangler secret put SECRET             # any long random string: openssl rand -hex 32
npx wrangler deploy                        # prints https://<name>.<subdomain>.workers.dev
```

Then in Claude: **Settings → Connectors → Add custom connector**, and give it

```
https://<name>.<subdomain>.workers.dev/mcp
```

Claude registers itself, opens the "Connect your NVIDIA account" page, and the user pastes their
key there. No key ever reaches your inbox, your logs, or your KV in plaintext.

What the connector gets you: the same three tools as the local MCP server, but hosted — usable from
claude.ai and Claude Desktop on any machine. What it does **not** do: change which model Claude uses.
Automatic failover is still a Claude Code feature (see below), because it needs `ANTHROPIC_BASE_URL`.

Endpoints, for the curious: `/.well-known/oauth-protected-resource`,
`/.well-known/oauth-authorization-server`, `POST /register` (DCR), `GET|POST /authorize`,
`POST /token` (authorization_code with PKCE S256, and refresh_token), `POST /mcp`.

### Test the connector locally

```sh
npm run test:connector        # full OAuth handshake against an in-memory KV, no Cloudflare needed
SECRET=dev npx wrangler dev   # or exercise it by hand on http://localhost:8787
```

## Prompts that work

These are ordinary MCP tools, so plain language is enough. Naming the tool is the most reliable form
and behaves identically in every client.

| You want | Say |
| --- | --- |
| Delegate a bulky job | `Use NVIDIA to summarise this file in 5 bullets.` |
| Guarantee the tool fires | ``Call nvidia_ask with this text: "…" max_tokens 800`` |
| Hand over a conversation | `Use nvidia_chat: system = "You are a precise editor", then continue this thread…` |
| See what the key can reach | `Use nvidia_models to list the models.` |

### When it pays off

Offloading replaces a long Claude *output* with a short Claude *input*, so the saving comes from length:

| Task | Worth offloading? |
| --- | --- |
| Translate a 40-page document | yes — the whole output moves to NVIDIA |
| Draft ten changelog entries | yes |
| Summarise a 500-line log | usually |
| Answer a one-line question | no — the tool round trip costs more than it saves |

The tool call and its result still pass through Claude's context, so this reduces usage rather than
eliminating it. What it never does is keep a *blocked* chat working: once the plan limit is hit, Claude
cannot call any tool. For that, use the [failover router](#use-automatic-failover-claude-code).

## Use automatic failover (Claude Code)

```sh
npx -y -p nvidia-claude-connector claude-nv
```

`claude-nv` starts the router on `127.0.0.1:8790` if it isn't already running, sets
`ANTHROPIC_BASE_URL`, and execs `claude` with whatever arguments you passed — same flags, same
authentication, same sessions.

```
        ┌──────────────┐   200 OK, streamed verbatim    ┌───────────────┐
claude ─▶│   router     │───────────────────────────────▶│  Anthropic    │
        │  :8790       │                                └───────────────┘
        │              │   429 / usage limit / 529 / 5xx
        │              │──────────────┐
        └──────────────┘              ▼
                              translate to OpenAI ➜ NVIDIA ➜ translate
                              back to Anthropic SSE ➜ claude keeps going
```

What survives translation: multi-turn history, system prompts, images, `tools`, `tool_choice`,
`tool_use` → `tool_calls`, `tool_result` → `role:"tool"`, streaming text deltas, streamed tool-argument
JSON (`input_json_delta`), `stop_reason`, usage numbers.

What does not: Anthropic's extended-thinking blocks (reasoning is disabled on the NVIDIA side),
prompt-cache accounting, and model-identity details. Errors that are *not* quota-related (401, 400,
bad model) are passed through untouched so you see the real problem instead of a confusing fallback.

Check state any time:

```sh
curl -s localhost:8790/health | jq
```

---

## Configuration

All optional; environment wins over the config file.

| Variable | Default | Meaning |
| --- | --- | --- |
| `NVIDIA_API_KEY` | — | Overrides the stored key. |
| `NVIDIA_MODEL` | `nvidia/nemotron-3-ultra-550b-a55b` | Primary model for both modes. |
| `NVIDIA_FALLBACK_MODELS` | `moonshotai/kimi-k3.1-pro,z-ai/glm-5.3-flash` | Tried in order when the primary is overloaded or unavailable. |
| `NVIDIA_BASE_URL` | `https://integrate.api.nvidia.com/v1` | Any NIM-compatible endpoint. |
| `NVIDIA_TIMEOUT_MS` | `300000` | Per-request ceiling. |
| `NVIDIA_FAILOVER_PORT` | `8790` | Router port used by `claude-nv`. |
| `ANTHROPIC_UPSTREAM` | `https://api.anthropic.com` | Where the router forwards when quota exists. |
| `FORCE_NVIDIA=1` | unset | Skip Anthropic entirely — how the fallback path is tested. |
| `NVIDIA_DISABLE_TOOLS=1` | unset | Never send tool definitions (for models without function calling). |

Reasoning is off by default (`chat_template_kwargs.enable_thinking: false`): it is much faster, and
reasoning models on a small budget spend everything thinking and return an empty answer. Tools
`nvidia_ask` / `nvidia_chat` accept `thinking: true` when a task needs it.

---

## Choosing a model

```
nvidia_models                      # in a Claude session, or:
npx -y -p nvidia-claude-connector nvidia-mcp   # then call tools/list + nvidia_models
```

Observed on a free key at the time of writing — latency varies, and NVIDIA's router queues under load:

| Model | Notes |
| --- | --- |
| `nvidia/nemotron-3-ultra-550b-a55b` | Default. Strong general model, ~1 s replies, native tool calls. |
| `moonshotai/kimi-k3.1-pro` | Long context, tool calls; slow to first token (~20 s). |
| `z-ai/glm-5.3-flash` | Fast/cheap option. |
| `mistralai/mistral-large-4-1t-a52b`, `stepfun-ai/step-5-preview`, `google/gemma-3-*` | Also exposed on free keys; tool support varies. |

---

## Development

```sh
npm test              # everything; live NVIDIA steps run only when a key is present
npm run test:unit     # translation layer, offline
npm run test:site     # Contact Us mailto builder, offline
npm run test:mcp      # real stdio handshake against the MCP server
npm run test:proxy    # fake Anthropic origins reproduce 200 / 429 / 400 branches
npm run test:connector# full OAuth handshake for the remote connector
```

90 checks in total: 27 translation, 10 contact-form, 14 MCP protocol, 12 routing, 27 connector.

The router tests never need a real usage limit: a fake Anthropic origin returns a genuine
`rate_limit_error` payload and the fallback path is exercised end to end.

To test failover against the real Claude Code binary without burning quota:

```sh
FORCE_NVIDIA=1 claude-nv -p "list the files here"
```

### Layout

```
bin/nvidia-mcp.mjs        MCP stdio server (JSON-RPC, three tools)
bin/nvidia-failover.mjs   Anthropic-compatible router with NVIDIA fallback
bin/claude-nv.mjs         launcher: starts the router, sets ANTHROPIC_BASE_URL
install.mjs               key prompt + validation + client registration
lib/anthropic.mjs         Anthropic ⇄ OpenAI translation (pure functions)
lib/nvidia.mjs            NIM client: model chain, retries, answer extraction
lib/config.mjs            key + config resolution
worker/src/index.js       remote MCP connector: OAuth + per-user key + tools
worker/test/              connector test (full handshake, no Cloudflare account)
docs/                     landing + support site (GitHub Pages), mailto.js is the contact logic
```

---

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `No NVIDIA API key found` | `npx nvidia-claude-connector`, or export `NVIDIA_API_KEY`. |
| MCP tool missing in Claude | Registration failed or the session wasn't restarted: `claude mcp list`. |
| Fallback answers are empty | `max_tokens` too small for a reasoning model; raise it or keep `thinking` off. |
| `HTTP 503` from NVIDIA | Their router is queueing; the client retries once and then moves to the next model. |
| Router says `key=MISSING` | It runs as a background process — start it with the key in the environment, or store the key first. |
| Everything goes to NVIDIA when it shouldn't | `FORCE_NVIDIA=1` is still set. |

## Website

`docs/` is a dependency-free landing + support site (light theme, MAK branding) with a Contact Us form
that composes a mail to **eng.moustafa.it@gmail.com**. Serve it locally with any static server:

```sh
python3 -m http.server 8000 --directory docs
```

To publish it, enable **Settings → Pages → Deploy from a branch → `main` / `docs`**.

## Legal and privacy

**Not affiliated.** This is an independent, private open-source project. It is not affiliated with,
endorsed by, sponsored by, or supported by Anthropic PBC or NVIDIA Corporation, and it is not an official
Anthropic or NVIDIA product. "Claude" is a trademark of Anthropic PBC; "NVIDIA" and its product names are
trademarks of NVIDIA Corporation. The names are used descriptively, only to state what the software
interoperates with — no logos are used, no endorsement is implied, and neither company provides support
for this project.

**What the failover router does — and doesn't.** It never bypasses authentication, a paywall, or a
technical restriction. It forwards requests to Anthropic exactly as Claude Code would, and only when
Anthropic *refuses* the request (429 / usage limit / 5xx) does it ask a different provider instead. Your
plan limits still apply to Claude; you simply keep working elsewhere while they're exhausted. Do not
present it as unlimited or bypassed access — it isn't, and marketing it that way would be both wrong and
needlessly antagonistic.

**What the hosted connector stores.**

| Stored | Not stored |
| --- | --- |
| Your NVIDIA key, encrypted with AES-GCM (key derived from the deployment's `SECRET`) | Prompts, completions, or any conversation content |
| A client record for each connector registration | Your Claude account, email, or identity |
| Access tokens (8 h) and refresh tokens (30 d), **hashed** with SHA-256 | Plaintext keys or tokens, ever |

Nothing is shared between users, and no analytics are collected. Your prompts go only to NVIDIA's API
(`integrate.api.nvidia.com`), where their own terms apply. To delete your data: remove the connector,
revoke the key at <https://build.nvidia.com>, and ask the operator to delete the KV entry — or, if you
run your own deployment, `wrangler kv key delete --binding KEYS <ref>`.

**If you operate a public instance**, you are handling other people's credentials. Add a privacy notice
that names you as the operator, keep the retention above accurate, and provide a deletion contact. In the
EU/UK this is personal data; prompts travelling to NVIDIA in the US is an international transfer worth
disclosing.

**NVIDIA free-tier keys** are intended for evaluation. Check the terms on
<https://build.nvidia.com> before pointing production or commercial volume at one.

**Licence.** MIT — no warranty, no liability. Use at your own risk.

## License

MIT
