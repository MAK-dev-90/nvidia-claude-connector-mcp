# LinkedIn post

## Main post

My Claude Code session died at 2am with "usage limit reached". I fixed it over a weekend.

The wall is familiar: one heavy task and Claude goes quiet until the weekly reset. So I built a bridge
between Claude and NVIDIA's models.

It does two things:

→ An MCP connector. Claude hands off work — summaries, translations, bulk extraction, drafts — to
Nemotron, Kimi or GLM, running on your own NVIDIA key. Each person pastes their key once on a secure
connect page; it is validated in a single request, encrypted at rest, never shared, and revocable in
one click.

→ A failover router for Claude Code. It sits in front of the Anthropic API. Quota available? Transparent
pass-through. Limit hit? The request is replayed on NVIDIA and the session keeps going — tool calls
included, not just chat.

No Docker. No LiteLLM. Zero dependencies.

Unofficial side project — not affiliated with Anthropic or NVIDIA.

What I won't pretend: no MCP server can change which model Claude itself uses. MCP is a tool protocol.
It can give Claude a way to delegate, and give Claude Code a fallback — that is all it does. Most tools
in this space quietly imply otherwise; the README says it plainly, in the first section.

90 automated checks, including a real 429 from Anthropic to prove the fallback and a full OAuth
handshake for the hosted connector.

Repo: github.com/MAK-dev-90/nvidia-claude-connector-mcp

#ClaudeCode #MCP #NVIDIA #OpenSource #DevTools

## First comment (optional)

Live connector, if you want to try it without deploying anything:
https://nvidia-claude-connector-mcp.mak-dev-90.workers.dev/mcp
Add it in Claude → Settings → Connectors → Add custom connector. It asks for your own NVIDIA key.

## Short variant

Your Claude plan runs out. The work doesn't have to.

I built nvidia-claude-connector:
→ an MCP connector so Claude can delegate work to NVIDIA-hosted models on your own key
→ a failover router so Claude Code keeps running when the Anthropic limit hits (tool calls included)

No Docker, no LiteLLM, zero dependencies. Honest about what MCP can and cannot do:
github.com/MAK-dev-90/nvidia-claude-connector-mcp

#ClaudeCode #MCP #NVIDIA #OpenSource
