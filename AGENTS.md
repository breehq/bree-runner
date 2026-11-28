# AGENTS.md: bree-runner

The process inside each agent sandbox that connects the harness (Claude Code or Codex) to the core.

## Read first

This repo is one project of Bree. The rules that apply to every Bree repo are in the home repo:

- `../AGENTS.md` when this repo is checked out inside the home repo, or [benjaminwood/bree/AGENTS.md](https://github.com/benjaminwood/bree/blob/main/AGENTS.md)
- [docs/architecture.md](https://github.com/benjaminwood/bree/blob/main/docs/architecture.md) and [docs/decisions/](https://github.com/benjaminwood/bree/tree/main/docs/decisions)

## Scope

Serves HTTP/WebSocket inside the actor; the core reaches it through Agent Substrate's router (which also wakes a suspended actor), and it never dials the core. Bridges ACP v2 (ADR 0020): starts the harness through its ACP adapter, owns the ACP session's lifecycle, forwards the core's JSON-RPC messages unchanged and logs everything on the wire for the core to read; configures the harness's MCP connection to the core's tool gateway, its placeholder model credential and trust for the egress CA; answers Substrate's wake probe and re-checks the harness after every resume. Owns the versioned core–runner protocol. Harness-specific code lives here, never in the core.

Never receives credentials. TypeScript on Node 22: the ACP adapters are Node programs, so Node is in the image anyway.

## Working here

- `npm ci && npm run build && npm test`. Tests run real runner processes against `test/fake-agent.ts`; no API keys. `npm run smoke` drives a real harness when you have a key (see README).
- [docs/protocol.md](docs/protocol.md) is the contract with the core. Change it in the same commit as the behavior.
- Runtime dependencies stay minimal: `@agentclientprotocol/sdk` and `jose`. No native modules.
- Relay ACP messages verbatim and don't interpret what you forward. A new ACP feature should need no change here.
- Fail closed: an unanswered harness request gets an error answer, an unknown token gets 401, a harness that can't load its session fails the request loudly.

## Status

Protocol v1, a generic ACP v2 bridge with session and workspace archives for moves (ADR 0022), works end to end against a fake v2 agent and in the dev cluster. Not yet: the harness's MCP connection to the tool gateway beyond passing `mcp_servers` through, egress CA trust, WebSocket.
