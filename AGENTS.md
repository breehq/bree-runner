# AGENTS.md: bree-runner

The process inside each agent sandbox that connects the harness (Claude Code or Codex) to the core.

## Read first

This repo is one project of Bree. The rules that apply to every Bree repo are in the home repo:

- `../AGENTS.md` when this repo is checked out inside the home repo, or [benjaminwood/bree/AGENTS.md](https://github.com/benjaminwood/bree/blob/main/AGENTS.md)
- [docs/architecture.md](https://github.com/benjaminwood/bree/blob/main/docs/architecture.md) and [docs/decisions/](https://github.com/benjaminwood/bree/tree/main/docs/decisions)

## Scope

Serves HTTP/WebSocket inside the actor; the core reaches it through Agent Substrate's router (which also wakes a suspended actor), and it never dials the core. Starts the harness through its ACP adapter and relays turns, streamed output, cancellations and permission requests; configures the harness's MCP connection to the core's tool gateway, its placeholder model credential and trust for the egress CA; answers Substrate's wake probe and re-checks the harness after every resume. Owns the versioned core–runner protocol. Harness-specific code lives here, never in the core.

Never receives credentials. Language: to be decided.

## Status

No code yet.
