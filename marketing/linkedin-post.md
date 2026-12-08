# LinkedIn post

## Main post

Your Claude plan runs out. The work doesn't have to.

I kept hitting the same wall: one heavy task and Claude goes quiet until the weekly reset. So I built
a bridge between Claude and NVIDIA's models.

It's two things in one repo:

→ An MCP connector. Claude can hand off work — summaries, translations, bulk extraction, drafts — to
Nemotron, Kimi or GLM, running on your own NVIDIA key. Each person pastes their key once on a secure
connect page; it is validated with a single request, encrypted at rest, never shared, and revocable in
one click.

→ A failover router for Claude Code. It sits in front of the Anthropic API. Quota available? Transparent
pass-through. Limit hit? The request is replayed on NVIDIA and the session keeps going — tool calls
included, not just chat.

No Docker. No LiteLLM. Zero dependencies.

One thing I won't pretend: no MCP server can change which model Claude itself uses. MCP is a tool
protocol. What it can do is give Claude a way to delegate, and give Claude Code a fallback. That
distinction is in the README on purpose, because the internet is full of tools that quietly imply
otherwise.

Built with 90 automated checks — including a real 429 from Anthropic to prove the fallback, and a full
OAuth handshake for the hosted connector.

Repo: github.com/MAK-dev-90/nvidia-claude-connector-mcp

#ClaudeCode #MCP #NVIDIA #OpenSource #DevTools #AI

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
