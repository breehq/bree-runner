# bree-runner

The process inside each agent's sandbox. It runs the harness (Claude Code or
Codex) and connects it to [`bree-core`](https://github.com/breehq/bree-core),
over the Agent Client Protocol.

It's part of [Bree](https://github.com/breehq/bree). The vision, architecture
and decisions live in the home repo, and this repo is cloned into it as
`runner/` by `bin/bootstrap`.

## What it does

**A generic ACP bridge** ([ADR 0020](https://github.com/breehq/bree/blob/main/docs/decisions/0020-acp-bridge-runs-direct-tasks.md)).
The runner starts the harness through its ACP v2 adapter and owns the session's
lifecycle. The core sends it any JSON-RPC message, which it forwards to the
harness unchanged, so a message steers work in progress as soon as it
arrives. The runner doesn't interpret what it relays, and a new ACP feature
needs no change here.

**A durable log.** Everything on the wire, in both directions, goes into an
append-only log in the sandbox, and the core reads it from a cursor. Agent
sandboxes are suspended when idle and resumed on demand, so nothing is lost
in between: after a cold boot, the runner restarts the harness and resumes
its session (`session/resume`) where it left off.

**Never dials out to the core.** The core reaches the runner inbound,
through Agent Substrate's router, which also wakes a suspended sandbox. Each
request carries a short-lived token the core signs (EdDSA), addressed to this
sandbox alone and never accepted twice.

**Holds no credentials** ([ADR 0003](https://github.com/breehq/bree/blob/main/docs/decisions/0003-credentials-never-in-sandbox.md)).
The harness gets a placeholder model key, which Substrate's egress gateway
replaces with the real one on the way out, and the core's tool gateway as its
MCP server.

**Harness parity.** Claude Code and Codex are equals. Everything specific to
one harness lives here, never in the core.

**Moves between sandboxes** ([ADR 0022](https://github.com/breehq/bree/blob/main/docs/decisions/0022-agents-change-their-environment.md)).
When an agent moves into a new build of its environment, the runner exports
the harness's session files and the workspace's own work, and the runner in
the new sandbox imports them and resumes the same session.

**Fails closed.** A harness request the core doesn't answer gets an error, an
unknown token gets 401, and a session that can't load fails loudly.

The contract with the core is [docs/protocol.md](docs/protocol.md).

## Build and test

Node 22.

```bash
npm ci
npm run build   # tsc → dist/
npm test        # node:test, against a fake ACP agent; no API keys needed
```

Tests start real runner processes on random local ports, with state in the OS temp dir (`RUNNER_TEST_TMP` overrides it).

## Run

```bash
BREE_ACTOR_ID=dev/actor-1 \
BREE_CORE_PUBLIC_KEY_FILE=core.pub.pem \
BREE_STATE_DIR=/tmp/bree-runner \
BREE_RUNNER_PORT=8080 \
npm start
```

SIGTERM is ignored (Substrate evicts by suspending), SIGINT exits.

The harness adapter must be on `PATH` or named by `BREE_HARNESS_CMD_*`. It inherits the runner's environment, so adapter settings (such as codex-acp's `DEFAULT_AUTH_REQUEST`) go in the runner's environment.

### Smoke test against a real harness

Not part of `npm test`. Needs the harness's credential in your environment (`ANTHROPIC_API_KEY`, or `OPENAI_API_KEY`/`CODEX_API_KEY`), and runs the adapter through `npx` unless `BREE_HARNESS_CMD_*` is set.

```bash
npm run build
npm run smoke -- claude-code "List the files here, then say hello."
npm run smoke -- codex "say hi" --allow --model <id>
```

It mints its own keypair, starts a runner in a temp dir, sends one prompt, prints the agent's text until it's idle, and answers permission requests with reject (or allow with `--allow`).

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `BREE_ACTOR_ID` (or `BREE_ACTOR_METADATA_DIR`: a Substrate `actorMetadata` volume with `atespace` and `name` files, re-read per request) | required | `<atespace>/<actor>`; the JWT `aud` the runner accepts |
| `BREE_CORE_PUBLIC_KEY` | | The core's public key: SPKI PEM or a JWK (JSON) |
| `BREE_CORE_PUBLIC_KEY_FILE` | | Path to the same, if `BREE_CORE_PUBLIC_KEY` is unset |
| `BREE_JWT_ALG` | `EdDSA` | The one JWS algorithm accepted |
| `BREE_JWT_ISSUER` | unset | If set, the required `iss` |
| `BREE_JWT_MAX_LIFETIME_SEC` | `300` | Reject tokens whose `exp` is further out than this |
| `BREE_JWT_CLOCK_TOLERANCE_SEC` | `5` | Clock skew allowed on `exp`/`nbf` |
| `BREE_STATE_DIR` | `/var/lib/bree-runner` | The log (`events.ndjson`), session (`session.json`) and `gitconfig` |
| `BREE_RUNNER_PORT` | `80` | Listen port (`0` picks one; the `listening` log line says which) |
| `BREE_RUNNER_HOST` | `0.0.0.0` | Listen address |
| `BREE_REQUEST_TIMEOUT_MS` | `300000` | A harness request the core doesn't answer gets an error after this |
| `BREE_EVENTS_MAX_WAIT_SEC` | `60` | Cap on `GET /v1/log?wait=` |
| `BREE_MAX_BODY_BYTES` | `10485760` | Request body limit |
| `BREE_HARNESS_CMD_CLAUDE_CODE` | `claude-agent-acp` | Adapter command: a JSON array, or a whitespace-separated command line |
| `BREE_HARNESS_CMD_CODEX` | `codex-acp` | Same, for Codex |

Logs are JSON lines on stderr. The harness's stderr passes through.

## Layout

- `src/main.ts`: entry point, signals
- `src/server.ts`: HTTP routes
- `src/runner.ts`: the bridge: session lifecycle, forwarding, answers on someone's behalf, recovery
- `src/harness.ts`: the adapter subprocess and its newline-delimited JSON-RPC
- `src/jsonrpc.ts`: JSON-RPC message shapes
- `src/eventlog.ts`: the append-only NDJSON log
- `src/auth.ts`: JWT verification and the `jti` replay cache
- `test/fake-agent.ts`: a scripted ACP v2 agent for tests, steerable mid-run
- `scripts/smoke.ts`: one real prompt against a real harness

Versions in use: ACP protocol version 2 (Preview); `@agentclientprotocol/sdk` 2.12.0 for the tests' fake agent and types; adapters `@agentclientprotocol/claude-agent-acp` 0.113.0 and `@agentclientprotocol/codex-acp` 2.12.1.

## License

[PolyForm Shield 1.0.0](LICENSE.md): you may use, change and run Bree for
any purpose except providing a product that competes with it.
