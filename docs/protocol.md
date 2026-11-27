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

One algorithm is accepted (EdDSA by default). `exp`, `jti` and `aud` are required, and a token whose `exp` is more than 5 minutes out is rejected. Every request needs a fresh token, including each reconnect to `/v0/events`.

The runner verifies the token against the core's public key from its template. Anything that fails verification gets a 401. The router's mTLS allowlist proves the caller is *a* trusted client. The JWT proves the core meant *this* session.

## Endpoints

| Method and path | Purpose |
|---|---|
| `GET /healthz` | The wakeup probe. Returns 200 once the runner is serving. Each call records a **wake**, and after a cold boot it restarts the harness from on-disk state. No auth: it carries no data. |
| `GET /v0/info` | Protocol versions supported, runner version, harness and version, wake count, session state, last event `seq`. |
| `PUT /v0/session` | Configure the session: `harness` (`claude-code` or `codex`), `model`, `cwd`, MCP servers (the tool gateway's URL; the auth header is injected by egress), a `system_prompt` to append, `builtin_tools`, and `model_credential`. Idempotent. Creates or loads the ACP session. |
| `POST /v0/turns` | Start a turn: `{turn_id, principal: {id, display_name}, prompt: [ACP content blocks]}`. `turn_id` is the idempotency key, so a repeat returns the same result. Returns 202, or 409 with the active `turn_id` if another turn is running. The principal is for context only: it confers no authority in the sandbox. Optional `git: {name, email}` is who the turn's commits are by (ADR 0017): the runner writes it to the harness's global git config (`GIT_CONFIG_GLOBAL`) for this turn, and without it git refuses to commit rather than guess an identity. |
| `POST /v0/turns/{turn_id}/cancel` | Cancel through ACP `session/cancel`. Idempotent. |
| `GET /v0/events?after=<seq>&wait=<s>` | The **event log** from `seq` onward, as NDJSON, streamed until `wait` expires (at most 60 s). The client reconnects with the last `seq` it saw. |
| `POST /v0/permissions/{request_id}` | Answers a harness permission request with an option id. |
| `POST /v0/services` | Starts an environment's services, `{"services": {name: {run, ready, env}}}`, unless they're already running, and waits until each `ready` command exits 0 (up to 2 minutes). They run detached, beside the harness, so a snapshot captures them. 502 `service_exited` if one exits first, 504 `service_not_ready` if one isn't ready in time. |
| `GET /v0/services` | Each service's state: `ready` and `exited`. |
| `POST /v0/exec` | Runs `{"command", "env", "cwd", "timeout_s"}` with `sh -c` in `/workspace` and returns `exit_code`, `output` (combined, up to 1 MiB) and `seconds`. Used for the warm stage (ADR 0016). |

Errors are JSON, `{"error": "<code>", "message": "…"}`, plus fields named below.

### `GET /healthz`

Returns `{"ok": true, "wake_count": n}` at once. If a session is configured and the harness isn't running, it starts the harness in the background and `session/load`s the session; `harness_restarted` marks when that finishes. The probe doesn't wait for it, because Substrate's probe gives each attempt 250 ms. A turn that arrives meanwhile waits for the harness.

### `PUT /v0/session`

```json
{"harness": "claude-code", "model": "sonnet", "cwd": "/workspace", "mcp_servers": [/* ACP McpServer objects, verbatim */], "system_prompt": "You are Bree's front agent…"}
```

`model`, `mcp_servers` and `system_prompt` are optional. The system prompt goes to the harness as ACP `systemPrompt` in `append` mode, on `session/new` and on every `session/load`; a harness that doesn't advertise `sessionCapabilities.systemPrompt` fails the request. `builtin_tools: false` (default `true`) turns off the harness's own tools, such as its shell and file editing, leaving only the MCP servers: for Claude Code it sets the SDK's `tools` to none through ACP `_meta.claudeCode.options`. A harness the runner can't do this for gets 400 `unsupported` (Codex, for now). `model_credential` says how the organization pays for models: `anthropic_api_key`, `anthropic_oauth_token` (Claude Code) or `openai_api_key` (Codex); another value for the harness gets 400. The harness starts with only the matching variable (`ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN` or `OPENAI_API_KEY`) set to `placeholder`, and with any other credential variable in the runner's environment removed; the egress gateway injects the real value (ADR 0012). The model is set through the ACP session config option whose category is `model`; a harness without one, or a model it rejects, fails the request. The configuration is fixed once set: the same body again returns 200 with `/v0/info`, a different one returns 409 `session_conflict`. If the harness can't start or open the session, 502 `harness_failed`, and the request can be retried.

### `POST /v0/turns`

`turn_id` is 1–128 characters of `[A-Za-z0-9._:-]`, and `principal.id` is required. The response, 202 for a new turn and for a repeat, is the turn's current state:

```json
{"turn_id": "…", "state": "running", "started_seq": 12, "stop_reason": null, "error": null}
```

`state` is `running`, `completed` or `failed`. A repeat isn't compared with the original body. 409 `busy` carries `active_turn_id`; 409 `session_not_configured` comes before `PUT /v0/session`. The prompt goes to the harness unchanged.

### `POST /v0/turns/{turn_id}/cancel`

202 with the turn's state while it runs, 200 once it has finished, 404 for an unknown turn. Cancelling answers the turn's pending permission requests with `cancelled` and sends ACP `session/cancel`. The turn ends with `turn_completed`, usually with `stop_reason: "cancelled"`.

### `GET /v0/events`

`after` is exclusive and defaults to 0, so `after=0` reads the whole log. `wait` defaults to 0, which returns what's there and ends. Otherwise the response streams new events until `wait` seconds pass, even if a turn ends sooner. `seq` starts at 1 and has no gaps.

### `POST /v0/permissions/{request_id}`

Body `{"option_id": "…"}`, one of the request's ACP `options`. 200 `{"request_id", "outcome"}`. Repeating the same answer returns 200, a different one 409 `already_resolved`. An unknown or expired request is 404, and so is any request from before a restart, because the harness that asked is gone. An option that wasn't offered is 400.

If the core doesn't answer within the timeout (5 minutes by default), the runner picks the request's `reject_once` option, else `reject_always`, else answers `cancelled`.

## Events

One JSON object per line, appended to a log on disk so that it survives a cold boot:

```json
{"seq": 42, "turn_id": "…", "at": "2026-11-15T20:01:02.345Z", "type": "acp_update", "acp": { /* session/update params, verbatim */ }}
```

`turn_id` is present on events that belong to a turn and absent otherwise. Types:
- `turn_started`: with `principal` and `prompt`
- `acp_update`: an agent message chunk, tool call, plan and so on, verbatim from ACP, in `acp`. Updates outside a turn (an adapter's `available_commands_update` after `session/new`, say) have no `turn_id`. The history that `session/load` replays is not relayed: it is already in the log.
- `permission_request`: the ACP request in `acp`, with a `request_id`
- `permission_resolved`: `request_id`, the ACP `outcome`, and `by`: `core`, `timeout`, `cancel`, or `harness` (the harness withdrew it or exited)
- `turn_completed`: with the ACP `stopReason` as `stop_reason`
- `turn_failed`: with an `error`. A turn still running when the runner restarts fails on recovery.
- `harness_restarted`: the harness was started again and the conversation reloaded with `session/load`, with `acp_session_id`, `harness` and `harness_info`
- `wake`: with `wake_count`

The log is written before the event is visible, and fsynced on every event except `acp_update`. A torn last line from a crash is dropped on start.

## State on disk

In the state dir: `events.ndjson`, the log, and `session.json`, the session configuration and the ACP session id. Everything else (turns, wake count, harness state) is rebuilt from these on start. The first `PUT /v0/session` uses ACP `session/new`; every later harness start uses `session/load` with the stored id.

`GET /v0/info` returns `protocol_versions`, `runner_version`, `harness`, `harness_info` (the adapter's ACP `agentInfo`), `harness_state` (`stopped`, `starting`, `ready`, `failed`), `harness_error`, `session_state` (`unconfigured`, `configured`, `created`), `acp_session_id`, `active_turn_id`, `wake_count` and `last_seq`.

**Permission requests are not where rules are enforced.** The gateways do that. The core answers these requests from policy in code, and it treats them as information about what the harness is about to do.

## Versioning

Paths carry the major version (`/v0/...`). `GET /v0/info` lists the versions supported. The core refuses a runner whose supported range doesn't overlap its own. A breaking change gets a new prefix, and the runner serves both for at least one release.

## Open

- **The `jti` replay cache lives in memory.** It survives suspend and resume in the memory snapshot, but a cold boot forgets it, so a captured token could be replayed for the rest of its lifetime. Persisting it is cheap. Rejecting tokens issued before boot isn't an option: the request that wakes the actor carries a token minted before the boot.
- **The event log has no retention.** It grows without bound and is held in memory. It needs compaction and a way to say "seq n is gone" (410 for an `after` below the first kept seq).
- **Idempotent turns don't compare bodies.** A reused `turn_id` with a different prompt is silently treated as a repeat. A hash of the body, and 409 on a mismatch, would catch core bugs.
- **"A repeat returns the same result" became "returns the turn's current state".** A repeat after completion returns `completed`, not the original `running`. That seems more useful, but it isn't literally the same response.
- **`wake` on every `/healthz`.** Substrate probes once per wake, so this is right for Substrate. But the endpoint is unauthenticated, so anything the router admits can grow the log, and a probe attempt that times out after the runner answered counts twice.
- **Harness authentication** is the adapter's own business. codex-acp asks for an ACP `authenticate` unless `DEFAULT_AUTH_REQUEST` is set in its environment. With placeholder credentials and the egress gateway, codex-acp's `gateway` auth method may be the right fit.

- Whether the harness's own permission mode should be "allow everything" inside the sandbox, relying on the gateways, or should route requests to the core. Decide after measuring the round-trip cost.
- Attachments (files a human sends in Slack) and large outputs: inline content blocks or object storage?
