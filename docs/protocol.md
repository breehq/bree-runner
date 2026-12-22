# Core ↔ runner protocol, v1

The core talks to a session's runner over HTTP, through Agent Substrate's router, on port 80. Every request carries `ate-target-actor: <atespace>/<actor>`. A request to a suspended actor resumes it.

The runner is a bridge for ACP v2 (ADR 0020). It speaks ACP to the harness over stdio, owns the ACP session's lifecycle, and passes everything else through: the core sends JSON-RPC messages for the harness, and reads everything on the wire from a log.

## Design constraints

- **Connections break.** The router caps how long a stream can last, and a suspend breaks open connections. No state lives only in a connection: answers arrive in the log, never in an HTTP response, and every operation is idempotent or keyed.
- **No secrets in the sandbox.** The runner verifies the core's requests with a **public key**. It never holds a shared secret.
- **ACP stays ACP.** Messages are relayed and logged verbatim. The runner adds no schema of its own for agent output, and it doesn't interpret the messages it forwards.

## Authentication

Each request carries `Authorization: Bearer <JWT>`, signed by the core:

- `aud` = the actor's `<atespace>/<actor>`
- `exp` ≤ 5 minutes
- `jti`, which the runner rejects on reuse within the token's lifetime

One algorithm is accepted (EdDSA by default). `exp`, `jti` and `aud` are required, and a token whose `exp` is more than 5 minutes out is rejected. Every request needs a fresh token, including each reconnect to `/v1/log`.

The runner verifies the token against the core's public key from its template. Anything that fails verification gets a 401. The router's mTLS allowlist proves the caller is *a* trusted client. The JWT proves the core meant *this* session.

### Epoch fencing (feature `epoch`)

A token may carry `epoch`, a non-negative integer: the claim epoch of the coordinator that owns this agent, which rises with every change of owner (ADR 0028). The runner keeps the highest epoch it has accepted in `epoch.json`, written atomically before the request is served:

- an epoch lower than that gets 409 `stale_owner`, with `epoch` the highest, on every endpoint, reads included, so a deposed owner learns at once;
- an equal or higher one is accepted, and a higher one becomes the highest;
- a token without `epoch` is accepted only until the runner has accepted one, then gets 409 `stale_owner`: once any owner fences, every owner must;
- an `epoch` that isn't a non-negative integer gets a 401.

`GET /v1/info` returns the highest as `epoch` (`null` before the first).

## Endpoints

| Method and path | Purpose |
|---|---|
| `GET /healthz` | The wakeup probe. Returns 200 once the runner is serving. Each call records a **wake**, and after a cold boot it restarts the harness and resumes the session. No auth: it carries no data. |
| `GET /v1/info` | Protocol versions, `features` (below), the runner's version, the harness and its ACP `info` and `capabilities`, harness and session state, the ACP session id, wake count, last `seq`. |
| `PUT /v1/session` | Configures the session and opens it. Idempotent. |
| `POST /v1/acp` | One JSON-RPC message for the harness: a request, a notification, or the answer to one of the harness's requests. 202; the answer, if any, arrives in the log. |
| `GET /v1/log?after=<seq>&wait=<s>` | The **log** from `seq` onward, as NDJSON, streamed until `wait` expires (at most 60 s). The client reconnects with the last `seq` it saw. |
| `PUT /v1/git` | Who commits are by: `{name, email}`, or `null` for nobody. |
| `POST /v1/services` | Starts an environment's services, `{"services": {name: {run, ready, port, env}}}`, unless they're already running, and waits until each is ready: its `ready` command exits 0 and its `port` on localhost accepts connections (up to 2 minutes). They run detached, beside the harness, so a snapshot captures them. A service without `run` is a container beside the workspace (ADR 0021): the runner only waits for it. 502 `service_exited` if a started service exits first, 504 `service_not_ready` if one isn't ready in time. |
| `GET /v1/services` | Each service's state: `ready` and `exited`. |
| `* /v1/proxy/<port>/<path>` | One HTTP request to the service listening on `port`, on localhost (below). |
| `GET /v1/session/archive` | The harness's session files, as a gzipped tar, to resume the session in another sandbox (ADR 0022). |
| `PUT /v1/session/archive?harness=&cwd=` | Writes another sandbox's session files, before `PUT /v1/session`. 409 once the session is configured. |
| `POST /v1/files/archive` | A gzipped tar of workspace files: `{"tracked": true}` every file git tracks as it is in the working tree, `paths` any others, relative to the workspace, and `repository` the repository (below). The `bree-repository` header says which form it holds. |
| `PUT /v1/files` | Extracts a gzipped tar into the workspace, replacing existing files, then rebuilds a repository carried as `local`. 409 `repository_not_restored` if that fails, with the new `.git` removed. |
| `POST /v1/exec` | Runs `{"id", "command", "env", "cwd", "timeout_s"}` with `sh -c` in `/workspace` and returns `exit_code`, `output` (combined, up to 1 MiB), `seconds` and `timed_out`. Used for the warm stage (ADR 0023) and checkouts. With `id`, it runs once (below). |
| `GET /v1/exec/<id>` | A keyed exec's state: `running`, or `finished` with its `result`. 404 `exec_not_found`. |

Errors are JSON, `{"error": "<code>", "message": "…"}`, plus fields named below.

### `GET /healthz`

Returns `{"ok": true, "wake_count": n}` at once. If a session is configured and the harness isn't running, it starts the harness in the background and resumes the session; `harness_started` marks when that finishes. The probe doesn't wait for it, because Substrate's probe gives each attempt 250 ms. A message that arrives meanwhile waits for the harness.

### `PUT /v1/session`

```json
{"harness": "claude-code", "model": "sonnet", "cwd": "/workspace", "mcp_servers": [/* ACP McpServer objects, verbatim */], "system_prompt": "You are Bree's front agent…", "system_prompt_mode": "append"}
```

`model`, `mcp_servers`, `system_prompt`, `system_prompt_mode` and `mcp_tool_timeout_s` are optional.

- **The system prompt** goes to the harness as ACP `systemPrompt`, on `session/new` and on every `session/resume`. A harness that doesn't advertise `session.systemPrompt` fails the request.
- **`system_prompt_mode`** (default `append`) says whether the system prompt is added to the harness's own (`append`) or replaces it (`override`). Another value, or `override` without a `system_prompt`, gets 400. A harness the runner can't do `override` for gets 400 `unsupported` (Codex, for now), and an adapter that doesn't advertise `session.systemPrompt.mode.override` fails the request: the runner never appends a prompt it was asked to override. A session stored without the field is `append`.
- **`builtin_tools: false`** (default `true`) turns off the harness's own tools, such as its shell and file editing, leaving only the MCP servers. For Claude Code it sets the SDK's `tools` to `["ToolSearch"]` through ACP `_meta.claudeCode.options`: no shell or file tools, but MCP tools still load on demand rather than all upfront. A harness the runner can't do this for gets 400 `unsupported` (Codex, for now).
- **`model_credential`** says how the organization pays for models: `anthropic_api_key`, `anthropic_oauth_token` (Claude Code) or `openai_api_key` (Codex); another value for the harness gets 400. The harness starts with only the matching variable (`ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN` or `OPENAI_API_KEY`) set to `placeholder`, and with any other credential variable in the runner's environment removed. The egress gateway injects the real value (ADR 0012).
- **`mcp_tool_timeout_s`** is how long the harness waits for one MCP tool call, in seconds: the core's longest wait for a person's approval plus time to run, so the harness doesn't give up on a call and retry it. Claude Code gets it as `MCP_TOOL_TIMEOUT` and `CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT`, in milliseconds. Codex gets it as `tool_timeout_sec` on each HTTP server, which its ACP adapter can't set, so those servers go to Codex through `CODEX_CONFIG` (merged with any in the runner's environment) instead of ACP's `mcpServers`. Without it, each harness keeps its own default (60 seconds for both).
- **The model** is set through the session config option whose category is `model`. A harness without one, or a model it rejects, fails the request.

- **`acp_session_id`** resumes that session instead of opening a new one: a session moved here from another sandbox, whose files `PUT /v1/session/archive` wrote first.

The configuration is fixed once set: the same body again returns 200 with `/v1/info`, a different one returns 409 `session_conflict`. If the harness can't start or open the session, 502 `harness_failed`, and the request can be retried. The response's `acp_session_id` is the `sessionId` the core puts in its messages.

### `POST /v1/acp`

The body is one JSON-RPC 2.0 message, forwarded to the harness unchanged after it's logged:

- **A request** (`session/prompt`, `session/set_config_option`, `tool_call/cancel`, …). Its id is the core's to choose, except ids starting with `runner:`, which are the runner's (400). The runner remembers every id the core has used: a repeat returns 202 `{"duplicate": true}` and isn't sent again. Use the message's own key as the id, and `idempotencyKey` on prompts, so retries are safe.
- **A notification** (`session/cancel`, …).
- **An answer** to a request from the harness, by its id. 404 `request_not_found` if no such request is pending (also once the harness that asked has exited), 409 `already_answered` for a second answer.

The session's lifecycle is the runner's: `initialize`, `session/new`, `session/resume`, `session/close`, `session/delete`, `auth/login` and `auth/logout` get 403 `runner_owned`. 409 `session_not_configured` comes before `PUT /v1/session`, and 502 `harness_failed` if the harness can't be started. A message that arrives while the harness is starting waits for it.

### `POST /v1/exec` with `id` (feature `exec_id`)

`id` is the caller's key for the execution: 1 to 200 printable ASCII characters, such as a build's warm stage or a workspace's checkout. The first request with an id logs `exec_started`, runs the command and logs `exec_finished`. A request with an id already used never runs the command again:

- while it runs, the request waits for it and returns the same outcome, so a caller that lost its connection, or a new owner of the agent, re-attaches by sending the same request;
- once it has ended, the request returns its outcome at once;
- with a different `command`, `env`, `cwd` or `timeout_s`, it gets 409 `exec_conflict`.

The response is the outcome plus `id`. An exec still running when the runner cold-starts is finished at start with `exit_code: null` and `interrupted: true`, and isn't run again. Ids are remembered for the life of the log. Without `id`, the command runs every time and nothing is logged.

### `POST /v1/services` (feature `service_restart`)

Each service started is logged as `service_started`, with its spec. A cold boot keeps files but not processes, so on start the runner starts again every command service the log names, in the background, and waits for each to be ready as before.

### `* /v1/proxy/<port>/<path>` (feature `proxy`)

The core reaches a sandbox only through its runner. A proxied request goes to `http://127.0.0.1:<port>/<path>` with the same method, query and body, and its answer comes back with the same status and body:

- `port` must be a service's declared `port`: 404 `service_not_found` otherwise. A service that is still starting, as after a cold boot, is waited for.
- Only `content-type`, `accept` and `bree-*` headers go through, both ways. The core's token stays with the runner. The answer adds `bree-proxied: <service>`.
- `bree-proxy-timeout-ms` bounds the whole request, readiness included: 1 ms to 15 minutes, default 60 s. 504 `upstream_timeout` past it.
- Bodies are capped at `BREE_MAX_BODY_BYTES` both ways: 413 `too_large` for the request, 502 `upstream_too_large` for the answer. 502 `upstream_unreachable` if the connection fails.

### `GET /v1/log`

`after` is exclusive and defaults to 0, so `after=0` reads the whole log. `wait` defaults to 0, which returns what's there and ends. Otherwise the response streams new entries until `wait` seconds pass. `seq` starts at 1 and has no gaps.

## The log

One JSON object per line, appended to a file so that it survives a cold boot:

```json
{"seq": 42, "at": "2026-11-27T20:01:02.345Z", "type": "acp", "from": "agent", "message": {"jsonrpc": "2.0", "method": "session/update", "params": {/* … */}}}
```

Types:
- `acp`: one JSON-RPC message, verbatim, in `message`. `from` says who sent it:
  - `client`: the core, through `POST /v1/acp`;
  - `agent`: the harness: updates, its requests, and answers to the core's and the runner's requests;
  - `runner`: the runner's own requests (`initialize`, `session/new`, `session/resume`, `session/set_config_option`), and answers it makes on someone's behalf (below).
- `harness_started`: with `resumed`, `acp_session_id`, `harness` and `harness_info`. After a resume, the harness's `state_update` before it says what the session is doing.
- `harness_exited`: with `code` and `signal`.
- `wake`: with `wake_count`.
- `signal`: with `signal`, the runner received a signal it outlives: `SIGTERM`, which Substrate sends when it evicts the actor from its worker. The runner keeps running; the core should suspend the actor so it can resume on another worker.
- `exec_started`: a keyed exec, with `id` and its `request` (`command`, `env`, `cwd`, `timeout_s`).
- `exec_finished`: with `id` and its `result` (`exit_code`, `output`, `seconds`, `timed_out`, and `interrupted` if a cold start cut it off).
- `service_started`: with `service` and its `spec`, each time the core starts one.

**The runner answers on someone's behalf when nobody else will:**
- A request of the core's that the harness can't answer, because it exited or the runner restarted, gets an error answer with code -32603.
- A request of the harness's that the core doesn't answer within the timeout (5 minutes by default) gets an error answer, which fails closed: an error to a permission request means the operation isn't approved.

The log is written before the message is sent or made visible, and fsynced on every entry except streamed `session/update`s (output chunks, tool call progress). A torn last line from a crash is dropped on start.

## State on disk

In the state dir: `events.ndjson`, the log; `session.json`, the session configuration and the ACP session id; `epoch.json`, the highest owner epoch; and `gitconfig`. Everything else is rebuilt from these on start. The first `PUT /v1/session` uses `session/new`; every later harness start uses `session/resume` with the stored id, without replay: the history is in the log already.

**Permission requests are not where rules are enforced.** The gateways do that. The core answers these requests from policy in code, and it treats them as information about what the harness is about to do.

## Moving a session (ADR 0022)

ACP resumes a session by id but can't export one, so the runner copies the harness's own files:

- Claude Code: `~/.claude/projects/<cwd with every non-alphanumeric replaced by ->/` (transcripts, the subagents' among them) and `~/.claude/session-env/`.
- Codex: `$CODEX_HOME/sessions/` (rollout files; Codex finds a thread missing from its SQLite index by file name).

The core moves a session in this order, streaming each archive from the old sandbox into the new one: `POST /v1/files/archive` into `PUT /v1/files`, `GET /v1/session/archive` into `PUT /v1/session/archive`, then `PUT /v1/session` with `acp_session_id` in the new one. The new runner's log starts at `seq` 1.

The repository moves in one of two forms:

- **`whole`:** `.git` and every tracked file.
- **`local`:** only the work origin doesn't have. The archive holds `.git/bree-move/`: a git bundle of the commits that aren't reachable from a remote-tracking ref (branches, `refs/stash`, a detached HEAD, and a `git stash create` commit for the index and working tree), the repository's config, and a manifest of refs, HEAD and the commits to fetch. The new runner runs `git init`, fetches those commits from origin (depth 50), unbundles the rest, sets the refs and HEAD, then reads the index and working tree from the stash commit. Untracked files that aren't in `paths`, reflogs, older stash entries and tags don't move. A repository without an origin and remote-tracking refs moves `whole` instead.

Archives are tar with PAX names, of files, directories and symlinks only. An entry may not leave its root or write through a symlink, and a session import writes only the harness's session paths. `BREE_MAX_ARCHIVE_BYTES` (2 GiB) caps what an import extracts.

## Versioning

Paths carry the major version (`/v1/...`). `GET /v1/info` lists the versions supported and the ACP version spoken with the harness (2). The core refuses a runner whose supported range doesn't overlap its own.

Changes within a major version are additive. `features` in `GET /v1/info` names the additions a runner has, because runners in older snapshots lack them:

- `epoch`: epoch fencing (above).
- `exec_id`: keyed `POST /v1/exec` and `GET /v1/exec/<id>`.
- `signal_event`: the `signal` log entry.
- `proxy`: `/v1/proxy/<port>/<path>`.
- `service_restart`: services logged and started again after a cold boot.
- `system_prompt_mode`: `system_prompt_mode` in `PUT /v1/session`. A runner without it ignores the field and appends.

## Open

- **The `jti` replay cache lives in memory.** It survives suspend and resume in the memory snapshot, but a cold boot forgets it, so a captured token could be replayed for the rest of its lifetime. Persisting it is cheap. Rejecting tokens issued before boot isn't an option: the request that wakes the actor carries a token minted before the boot.
- **The log has no retention.** It grows without bound and is held in memory. It needs compaction and a way to say "seq n is gone" (410 for an `after` below the first kept seq).
- **The ids the core has used are remembered forever,** for deduplication. They should expire with the log.
- **`wake` on every `/healthz`.** Substrate probes once per wake, so this is right for Substrate. But the endpoint is unauthenticated, so anything the router admits can grow the log, and a probe attempt that times out after the runner answered counts twice.
- **Harness authentication** is the adapter's own business. codex-acp asks for `auth/login` unless `DEFAULT_AUTH_REQUEST` is set in its environment.
- Attachments (files a human sends in Slack) and large outputs: inline content blocks or object storage?
