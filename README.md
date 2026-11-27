# bree-runner

The process inside each agent sandbox that connects the harness (Claude Code or Codex) to the core.

Part of [Bree](https://github.com/benjaminwood/bree). The vision, architecture and decisions live in the home repo, and this repo is cloned into it as `runner/` by `bin/bootstrap`.

It serves the [core–runner protocol](docs/protocol.md) over HTTP and bridges it to the harness's ACP v2 adapter over stdio: the core sends any JSON-RPC message, and reads everything on the wire from the runner's log.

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
