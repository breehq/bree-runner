import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import path from "node:path";
import type { McpServer, SessionConfigOption } from "@agentclientprotocol/sdk/experimental/v2";
import { HARNESSES, type Config, type HarnessName } from "./config.js";
import type { EventLog } from "./eventlog.js";
import type { Fence } from "./fence.js";
import { writeGitConfig, type GitIdentity } from "./gitconfig.js";
import { Harness, RUNNER_ID_PREFIX, type ClientInfo } from "./harness.js";
import {
  errorResponse,
  idKey,
  INTERNAL_ERROR,
  isMessage,
  isNotification,
  isRequest,
  isResponse,
  type Id,
  type Message,
} from "./jsonrpc.js";
import { log } from "./log.js";
import { harnessMcp } from "./mcp.js";
import { isSessionPath, sessionPaths } from "./sessions.js";
import { extract, pack, type Extracted } from "./tar.js";
import type { Readable } from "node:stream";

export const PROTOCOL_VERSIONS = ["v1"] as const;
export const ACP_PROTOCOL_VERSION = 2;
/** Additions to protocol v1 that the core can't assume of an older runner. */
export const FEATURES = ["epoch", "exec_id", "signal_event", "proxy", "service_restart", "system_prompt_mode"];

/** Methods for the session's lifecycle, which the runner owns. */
const RUNNER_OWNED = new Set([
  "initialize",
  "session/new",
  "session/resume",
  "session/close",
  "session/delete",
  "auth/login",
  "auth/logout",
]);

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

type SessionConfig = {
  harness: HarnessName;
  model: string | null;
  cwd: string;
  mcp_servers: McpServer[];
  system_prompt: string | null;
  system_prompt_mode: SystemPromptMode;
  builtin_tools: boolean;
  model_credential: ModelCredential | null;
  mcp_tool_timeout_s: number | null;
};

/**
 * How the organization pays for models. The harness gets the matching variable
 * with a placeholder; the egress gateway injects the real credential (ADR 0012).
 */
type ModelCredential = "anthropic_api_key" | "anthropic_oauth_token" | "openai_api_key";

const CREDENTIAL_ENV: Record<ModelCredential, string> = {
  anthropic_api_key: "ANTHROPIC_API_KEY",
  anthropic_oauth_token: "CLAUDE_CODE_OAUTH_TOKEN",
  openai_api_key: "OPENAI_API_KEY",
};

const HARNESS_CREDENTIALS: Record<HarnessName, ModelCredential[]> = {
  "claude-code": ["anthropic_api_key", "anthropic_oauth_token"],
  codex: ["openai_api_key"],
};

/**
 * The harness's environment: the runner's, with only the session's credential
 * variable, as a placeholder, and git reading the config the runner writes.
 */
export function harnessEnv(base: NodeJS.ProcessEnv, credential: ModelCredential | null, gitConfig: string): NodeJS.ProcessEnv {
  const env = { ...base };
  for (const name of Object.values(CREDENTIAL_ENV)) delete env[name];
  if (credential) env[CREDENTIAL_ENV[credential]] = "placeholder";
  env.GIT_CONFIG_GLOBAL = gitConfig;
  return env;
}

type SystemPromptMode = "append" | "override";

type PersistedSession = SessionConfig & { acp_session_id: string | null };

type HarnessState = "stopped" | "starting" | "ready" | "failed";

type InitializeResult = {
  protocolVersion: number;
  info?: { name: string; version: string } | null;
  capabilities?: { session?: { systemPrompt?: { mode?: { override?: unknown } | null } | null } | null } & Record<string, unknown>;
};

type SessionResult = { sessionId?: string; configOptions?: SessionConfigOption[] };

/**
 * Bridges the core and the harness (ADR 0020): forwards the core's JSON-RPC
 * messages, logs everything on the wire, and owns the ACP session's lifecycle.
 */
export class Runner {
  private session: PersistedSession | null = null;
  private harness: Harness | null = null;
  private harnessStarting: Promise<Harness> | null = null;
  private harnessState: HarnessState = "stopped";
  private harnessError: string | undefined;
  private init: InitializeResult | null = null;
  private wakeCount = 0;
  /** The core's requests: every id it has sent, and those still unanswered. */
  private readonly clientSeen = new Set<string>();
  private readonly clientPending = new Map<string, Id>();
  /** The harness's requests awaiting the core's answer, with their deadlines. */
  private readonly agentPending = new Map<string, NodeJS.Timeout>();
  private readonly agentAnswered = new Set<string>();
  private readonly sessionFile: string;
  private readonly gitConfig: string;

  constructor(
    private readonly config: Config,
    private readonly events: EventLog,
    private readonly clientInfo: ClientInfo,
    private readonly fence: Fence,
  ) {
    this.sessionFile = path.join(config.stateDir, "session.json");
    this.gitConfig = path.join(config.stateDir, "gitconfig");
  }

  /** Rebuilds state from disk after a (cold) start. The core's unanswered requests died with the harness. */
  recover(): void {
    for (const event of this.events.all()) {
      if (event.type === "wake") this.wakeCount = event.wake_count as number;
      if (event.type !== "acp") continue;
      const m = event.message as Message;
      if (event.from === "client" && isRequest(m)) {
        this.clientSeen.add(idKey(m.id));
        this.clientPending.set(idKey(m.id), m.id);
      } else if (isResponse(m)) {
        this.clientPending.delete(idKey(m.id));
      }
    }
    this.failClientPending("the runner restarted before the harness answered");
    try {
      this.session = JSON.parse(readFileSync(this.sessionFile, "utf8")) as PersistedSession;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }

  wake(): number {
    this.wakeCount += 1;
    this.events.append("wake", { wake_count: this.wakeCount });
    if (this.session && !this.harness?.alive && !this.harnessStarting) {
      this.ensureHarness().catch((err: Error) => log("error", "harness restart failed", { error: err.message }));
    }
    return this.wakeCount;
  }

  info(): Record<string, unknown> {
    return {
      protocol_versions: PROTOCOL_VERSIONS,
      features: FEATURES,
      acp_protocol_version: ACP_PROTOCOL_VERSION,
      runner_version: this.clientInfo.version,
      harness: this.session?.harness ?? null,
      harness_info: this.init?.info ?? null,
      harness_capabilities: this.init?.capabilities ?? null,
      harness_state: this.harnessState,
      harness_error: this.harnessError ?? null,
      session_state: this.session ? (this.session.acp_session_id ? "created" : "configured") : "unconfigured",
      acp_session_id: this.session?.acp_session_id ?? null,
      wake_count: this.wakeCount,
      last_seq: this.events.lastSeq,
      epoch: this.fence.epoch,
    };
  }

  async configureSession(body: unknown): Promise<Record<string, unknown>> {
    const wanted = parseSessionConfig(body);
    const resume = isObject(body) ? body.acp_session_id : undefined;
    if (resume !== undefined && resume !== null && (typeof resume !== "string" || resume === "")) {
      throw new HttpError(400, "bad_request", "acp_session_id must be a session id");
    }
    if (this.session) {
      if (!sameConfig(this.session, wanted)) {
        throw new HttpError(409, "session_conflict", "the session is already configured differently", {
          session: configOf(this.session),
        });
      }
    } else {
      this.session = { ...wanted, acp_session_id: (resume as string | undefined) ?? null };
      this.persistSession();
    }
    await this.readyHarness();
    return this.info();
  }

  /** The harness's session files, to resume the session in another sandbox (ADR 0022). */
  exportSession(): Readable {
    const s = this.session;
    if (!s?.acp_session_id) throw new HttpError(409, "session_not_configured", "there's no session to export");
    return pack(this.config.home, sessionPaths(s.harness, s.cwd, this.config.home, process.env));
  }

  /** Writes another sandbox's session files, before the session is configured to resume it. */
  async importSession(stream: Readable, harness: string | null, cwd: string | null): Promise<Extracted> {
    if (this.session) throw new HttpError(409, "session_conflict", "the session is already configured; import before PUT /v1/session");
    if (!harness || !HARNESSES.includes(harness as HarnessName)) {
      throw new HttpError(400, "bad_request", `harness must be one of ${HARNESSES.join(", ")}`);
    }
    if (!cwd || !path.isAbsolute(cwd)) throw new HttpError(400, "bad_request", "cwd must be an absolute path");
    const allowed = (rel: string) => isSessionPath(harness as HarnessName, cwd, this.config.home, process.env, rel);
    return extract(stream, this.config.home, allowed, this.config.maxArchiveBytes);
  }

  setGit(body: unknown): Record<string, unknown> {
    const identity = parseGitIdentity(body);
    writeGitConfig(this.gitConfig, identity);
    return { git: identity };
  }

  /** Forwards one of the core's JSON-RPC messages to the harness. Answers arrive in the log. */
  async send(body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
    if (!isMessage(body)) throw new HttpError(400, "bad_request", "expected one JSON-RPC 2.0 message");
    if (!this.session) throw new HttpError(409, "session_not_configured", "PUT /v1/session first");

    if (isRequest(body)) {
      if (typeof body.id === "string" && body.id.startsWith(RUNNER_ID_PREFIX)) {
        throw new HttpError(400, "bad_request", `request ids starting with ${RUNNER_ID_PREFIX} are the runner's`);
      }
      if (RUNNER_OWNED.has(body.method)) {
        throw new HttpError(403, "runner_owned", `${body.method} is the runner's: it owns the session's lifecycle`);
      }
      const key = idKey(body.id);
      if (this.clientSeen.has(key)) return { status: 202, body: { duplicate: true } };
      const harness = await this.readyHarness();
      this.clientSeen.add(key);
      this.clientPending.set(key, body.id);
      const event = this.events.append("acp", { from: "client", message: body });
      harness.send(body);
      return { status: 202, body: { seq: event.seq } };
    }

    if (isResponse(body)) {
      const key = idKey(body.id);
      if (!this.agentPending.has(key)) {
        if (this.agentAnswered.has(key)) throw new HttpError(409, "already_answered", "the request was already answered");
        throw new HttpError(404, "request_not_found", "no pending request from the harness with that id");
      }
      const harness = this.harness;
      if (!harness?.alive) throw new HttpError(404, "request_not_found", "the harness that asked is gone");
      this.answered(key);
      const event = this.events.append("acp", { from: "client", message: body });
      harness.send(body);
      return { status: 202, body: { seq: event.seq } };
    }

    if (isNotification(body)) {
      const harness = await this.readyHarness();
      const event = this.events.append("acp", { from: "client", message: body });
      harness.send(body);
      return { status: 202, body: { seq: event.seq } };
    }

    throw new HttpError(400, "bad_request", "expected a JSON-RPC request, notification or response");
  }

  shutdown(): void {
    this.harness?.kill();
  }

  private async readyHarness(): Promise<Harness> {
    try {
      return await this.ensureHarness();
    } catch (err) {
      throw new HttpError(502, "harness_failed", (err as Error).message);
    }
  }

  private ensureHarness(): Promise<Harness> {
    if (this.harness?.alive) return Promise.resolve(this.harness);
    this.harnessStarting ??= this.startHarness().finally(() => {
      this.harnessStarting = null;
    });
    return this.harnessStarting;
  }

  private async startHarness(): Promise<Harness> {
    const session = this.session;
    if (!session) throw new Error("the session is not configured");
    this.harnessState = "starting";
    this.harnessError = undefined;
    const resuming = session.acp_session_id !== null;
    let self: Harness | undefined;
    const logSent = (message: Message) => this.events.append("acp", { from: "runner", message });
    try {
      mkdirSync(session.cwd, { recursive: true });
      if (!existsSync(this.gitConfig)) writeGitConfig(this.gitConfig, null);
      const mcp = harnessMcp(
        session.harness,
        session.mcp_servers,
        session.mcp_tool_timeout_s ?? null,
        harnessEnv(process.env, session.model_credential, this.gitConfig),
      );
      self = await Harness.start(this.config.harnessCommands[session.harness], session.cwd, mcp.env, {
        onMessage: (m) => this.fromHarness(self, m),
        onExit: (code, signal) => this.onHarnessExit(self, code, signal),
      });
      const init = await self.request<InitializeResult>(
        "initialize",
        { protocolVersion: ACP_PROTOCOL_VERSION, info: this.clientInfo, capabilities: {} },
        logSent,
      );
      if (init.protocolVersion !== ACP_PROTOCOL_VERSION) {
        throw new Error(`the harness speaks ACP v${init.protocolVersion}, not v${ACP_PROTOCOL_VERSION}`);
      }
      this.init = init;
      const params = {
        cwd: session.cwd,
        mcpServers: mcp.servers,
        ...systemPromptParam(init, session),
        ...harnessMeta(session),
      };
      let res: SessionResult;
      if (resuming) {
        res = await self.request<SessionResult>("session/resume", { sessionId: session.acp_session_id, ...params }, logSent);
      } else {
        res = await self.request<SessionResult>("session/new", params, logSent);
        if (!res.sessionId) throw new Error("session/new returned no sessionId");
        session.acp_session_id = res.sessionId;
        this.persistSession();
      }
      if (session.model) await applyModel(self, session.acp_session_id!, session.model, res.configOptions, logSent);
    } catch (err) {
      self?.kill();
      this.harnessState = "failed";
      this.harnessError = (err as Error).message;
      throw err;
    }
    this.harness = self;
    this.harnessState = "ready";
    this.events.append("harness_started", {
      resumed: resuming,
      acp_session_id: session.acp_session_id,
      harness: session.harness,
      harness_info: this.init?.info ?? null,
    });
    log("info", "harness ready", { pid: self.pid, resumed: resuming });
    return self;
  }

  private fromHarness(self: Harness | undefined, message: Message): void {
    if (isRequest(message)) {
      const key = idKey(message.id);
      this.agentAnswered.delete(key);
      this.agentPending.set(
        key,
        setTimeout(() => {
          if (!this.agentPending.has(key)) return;
          this.answered(key);
          const answer = errorResponse(message.id, INTERNAL_ERROR, "Bree didn't answer in time");
          this.events.append("acp", { from: "runner", message: answer });
          if (self?.alive) self.send(answer);
        }, this.config.requestTimeoutMs),
      );
      this.events.append("acp", { from: "agent", message });
      return;
    }
    if (isResponse(message)) this.clientPending.delete(idKey(message.id));
    this.events.append("acp", { from: "agent", message }, { sync: !isStreamedUpdate(message) });
  }

  private answered(key: string): void {
    clearTimeout(this.agentPending.get(key));
    this.agentPending.delete(key);
    this.agentAnswered.add(key);
  }

  private failClientPending(reason: string): void {
    for (const [, id] of this.clientPending) {
      this.events.append("acp", { from: "runner", message: errorResponse(id, INTERNAL_ERROR, reason) });
    }
    this.clientPending.clear();
  }

  private onHarnessExit(self: Harness | undefined, code: number | null, signal: NodeJS.Signals | null): void {
    log("warn", "harness exited", { code, signal });
    if (self && this.harness !== self && this.harnessState !== "starting") return;
    for (const [, timer] of this.agentPending) clearTimeout(timer);
    this.agentPending.clear();
    this.agentAnswered.clear();
    this.failClientPending("the harness exited before answering");
    this.events.append("harness_exited", { code, signal });
    if (self && this.harness === self) {
      this.harness = null;
      this.harnessState = "stopped";
    }
  }

  private persistSession(): void {
    mkdirSync(this.config.stateDir, { recursive: true });
    const tmp = `${this.sessionFile}.tmp`;
    const fd = openSync(tmp, "w");
    writeSync(fd, JSON.stringify(this.session, null, 2));
    fsyncSync(fd);
    closeSync(fd);
    renameSync(tmp, this.sessionFile);
  }
}

/** Streamed output is fsynced with the next event that matters; state changes and requests at once. */
function isStreamedUpdate(m: Message): boolean {
  if (m.method !== "session/update") return false;
  const update = (m.params as { update?: { sessionUpdate?: string } } | undefined)?.update;
  return update?.sessionUpdate !== "state_update";
}

async function applyModel(
  harness: Harness,
  sessionId: string,
  model: string,
  options: SessionConfigOption[] | null | undefined,
  logSent: (m: Message) => void,
): Promise<void> {
  const option = options?.find((o) => o.type === "select" && (o.category === "model" || o.configId === "model"));
  if (!option) throw new Error("the harness exposes no model config option");
  if (option.type === "select" && option.currentValue === model) return;
  await harness.request("session/set_config_option", { sessionId, configId: option.configId, type: "id", value: model }, logSent);
}

function configOf(s: SessionConfig): SessionConfig {
  return {
    harness: s.harness,
    model: s.model,
    cwd: s.cwd,
    mcp_servers: s.mcp_servers,
    system_prompt: s.system_prompt,
    system_prompt_mode: s.system_prompt_mode ?? "append",
    builtin_tools: s.builtin_tools,
    model_credential: s.model_credential,
    mcp_tool_timeout_s: s.mcp_tool_timeout_s ?? null,
  };
}

function sameConfig(a: SessionConfig, b: SessionConfig): boolean {
  return JSON.stringify(configOf(a)) === JSON.stringify(configOf(b));
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseSessionConfig(body: unknown): SessionConfig {
  if (!isObject(body)) throw new HttpError(400, "bad_request", "expected a JSON object");
  const { harness, model, cwd, mcp_servers, system_prompt, system_prompt_mode, builtin_tools, model_credential, mcp_tool_timeout_s } =
    body;
  if (typeof harness !== "string" || !HARNESSES.includes(harness as HarnessName)) {
    throw new HttpError(400, "bad_request", `harness must be one of ${HARNESSES.join(", ")}`);
  }
  if (model !== undefined && model !== null && typeof model !== "string") {
    throw new HttpError(400, "bad_request", "model must be a string");
  }
  if (typeof cwd !== "string" || !path.isAbsolute(cwd)) throw new HttpError(400, "bad_request", "cwd must be an absolute path");
  if (mcp_servers !== undefined && !(Array.isArray(mcp_servers) && mcp_servers.every(isObject))) {
    throw new HttpError(400, "bad_request", "mcp_servers must be an array of ACP McpServer objects");
  }
  if (system_prompt !== undefined && system_prompt !== null && typeof system_prompt !== "string") {
    throw new HttpError(400, "bad_request", "system_prompt must be a string");
  }
  if (![undefined, null, "append", "override"].includes(system_prompt_mode as string)) {
    throw new HttpError(400, "bad_request", "system_prompt_mode must be append or override");
  }
  if (system_prompt_mode === "override" && !system_prompt) {
    throw new HttpError(400, "bad_request", "system_prompt_mode: override needs a system_prompt");
  }
  if (builtin_tools !== undefined && typeof builtin_tools !== "boolean") {
    throw new HttpError(400, "bad_request", "builtin_tools must be a boolean");
  }
  if (
    model_credential !== undefined &&
    model_credential !== null &&
    !HARNESS_CREDENTIALS[harness as HarnessName].includes(model_credential as ModelCredential)
  ) {
    throw new HttpError(400, "bad_request", `model_credential ${JSON.stringify(model_credential)} doesn't work with ${harness}`);
  }
  if (
    mcp_tool_timeout_s !== undefined &&
    mcp_tool_timeout_s !== null &&
    !(Number.isInteger(mcp_tool_timeout_s) && (mcp_tool_timeout_s as number) > 0)
  ) {
    throw new HttpError(400, "bad_request", "mcp_tool_timeout_s must be a positive integer");
  }
  if (builtin_tools === false && !HARNESS_TOOLS_OFF[harness as HarnessName]) {
    throw new HttpError(400, "unsupported", `builtin_tools: false is not supported for ${harness} yet`);
  }
  if (system_prompt_mode === "override" && !HARNESS_PROMPT_OVERRIDE.includes(harness as HarnessName)) {
    throw new HttpError(400, "unsupported", `system_prompt_mode: override is not supported for ${harness} yet`);
  }
  return {
    harness: harness as HarnessName,
    model: (model as string | undefined) || null,
    cwd,
    mcp_servers: (mcp_servers ?? []) as McpServer[],
    system_prompt: (system_prompt as string | undefined) || null,
    system_prompt_mode: (system_prompt_mode as SystemPromptMode | undefined) ?? "append",
    builtin_tools: builtin_tools !== false,
    model_credential: (model_credential as ModelCredential | undefined) ?? null,
    mcp_tool_timeout_s: (mcp_tool_timeout_s as number | undefined) ?? null,
  };
}

/**
 * How each harness turns off its own tools, leaving only MCP servers. Claude Code
 * keeps ToolSearch: without it, every MCP tool loads upfront instead of on demand.
 */
const HARNESS_TOOLS_OFF: Partial<Record<HarnessName, Record<string, unknown>>> = {
  "claude-code": { claudeCode: { options: { tools: ["ToolSearch"] } } },
};

const HARNESS_PROMPT_OVERRIDE: HarnessName[] = ["claude-code"];

function harnessMeta(session: SessionConfig): { _meta?: Record<string, unknown> } {
  if (session.builtin_tools !== false) return {};
  return { _meta: HARNESS_TOOLS_OFF[session.harness] };
}

/** ACP's `systemPrompt` in the session's mode. A harness that doesn't advertise the mode fails the session. */
function systemPromptParam(init: InitializeResult, session: SessionConfig): { systemPrompt?: unknown } {
  if (!session.system_prompt) return {};
  const supported = init.capabilities?.session?.systemPrompt;
  if (supported == null) {
    throw new Error("the harness does not support an appended system prompt");
  }
  const mode = session.system_prompt_mode ?? "append";
  if (mode === "override" && supported.mode?.override == null) {
    throw new Error("the harness does not support overriding its system prompt");
  }
  return { systemPrompt: { mode, content: [{ type: "text", text: session.system_prompt }] } };
}

function parseGitIdentity(value: unknown): GitIdentity | null {
  if (value === undefined || value === null) return null;
  const ok = (s: unknown): s is string =>
    typeof s === "string" && s.length > 0 && s.length <= 256 && !/[\x00-\x1f\x7f]/.test(s);
  if (!isObject(value) || !ok(value.name) || !ok(value.email)) {
    throw new HttpError(400, "bad_request", "git must be {name, email}: non-empty, without control characters");
  }
  return { name: value.name, email: value.email };
}
