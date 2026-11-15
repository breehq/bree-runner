# Core ↔ runner protocol, v0 (draft)

The core talks to a session's runner over HTTP, through Agent Substrate's router, on port 80. Every request carries `ate-target-actor: <atespace>/<actor>`. A request to a suspended actor resumes it.

## Design constraints

- **Connections break.** The router caps how long a stream can last, and a suspend breaks open connections. No state lives only in a connection. Every operation is either idempotent or keyed.
- **No secrets in the sandbox.** The runner verifies the core's requests with a **public key**. It never holds a shared secret.
- **ACP stays ACP.** The runner relays ACP `session/update` payloads unchanged. It doesn't invent a second schema for agent output.

## Authentication

Each request carries `Authorization: Bearer <JWT>`, signed by the core:

- `aud` = the actor's `<atespace>/<actor>`
- `exp` ≤ 5 minutes
- `jti`, which the runner rejects on reuse within the token's lifetime

The runner verifies the token against the core's public key from its template. Anything that fails verification gets a 401. The router's mTLS allowlist proves the caller is *a* trusted client. The JWT proves the core meant *this* session.

## Endpoints

| Method and path | Purpose |
|---|---|
| `GET /healthz` | The wakeup probe. Returns 200 once the runner is serving. Each call records a **wake**, and after a cold boot it restarts the harness from on-disk state. No auth: it carries no data. |
| `GET /v0/info` | Protocol versions supported, runner version, harness and version, wake count, session state, last event `seq`. |
| `PUT /v0/session` | Configure the session: `harness` (`claude-code` or `codex`), `model`, `cwd`, MCP servers (the tool gateway's URL; the auth header is injected by egress). Idempotent. Creates or loads the ACP session. |
| `POST /v0/turns` | Start a turn: `{turn_id, principal: {id, display_name}, prompt: [ACP content blocks]}`. `turn_id` is the idempotency key, so a repeat returns the same result. Returns 202, or 409 with the active `turn_id` if another turn is running. The principal is for context only: it confers no authority in the sandbox. |
| `POST /v0/turns/{turn_id}/cancel` | Cancel through ACP `session/cancel`. Idempotent. |
| `GET /v0/events?after=<seq>&wait=<s>` | The **event log** from `seq` onward, as NDJSON, streamed until `wait` expires (at most 60 s). The client reconnects with the last `seq` it saw. |
| `POST /v0/permissions/{request_id}` | Answers a harness permission request with an option id. |

## Events

One JSON object per line, appended to a log on disk so that it survives a cold boot:

```json
{"seq": 42, "turn_id": "…", "at": "2026-11-15T20:01:02.345Z", "type": "acp_update", "acp": { /* session/update params, verbatim */ }}
```

Types:
- `turn_started`
- `acp_update`: an agent message chunk, tool call, plan and so on, verbatim from ACP
- `permission_request`: the ACP request, with a `request_id`
- `turn_completed`: with the ACP `stopReason`
- `turn_failed`: with an error
- `harness_restarted`: after a cold boot, the conversation reloaded from disk
- `wake`: with the wake count

**Permission requests are not where rules are enforced.** The gateways do that. The core answers these requests from policy in code, and it treats them as information about what the harness is about to do.

## Versioning

Paths carry the major version (`/v0/...`). `GET /v0/info` lists the versions supported. The core refuses a runner whose supported range doesn't overlap its own. A breaking change gets a new prefix, and the runner serves both for at least one release.

## Open

- Whether the harness's own permission mode should be "allow everything" inside the sandbox, relying on the gateways, or should route requests to the core. Decide after measuring the round-trip cost.
- Attachments (files a human sends in Slack) and large outputs: inline content blocks or object storage?
