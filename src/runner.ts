import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import path from "node:path";
import type {
  ContentBlock,
  McpServer,
  RequestPermissionOutcome,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionConfigOption,
  SessionNotification,
  StopReason,
  SystemPrompt,
} from "@agentclientprotocol/sdk";
import { HARNESSES, type Config, type HarnessName } from "./config.js";
import type { EventLog } from "./eventlog.js";
import { writeGitConfig, type GitIdentity } from "./gitconfig.js";
import { Harness, type ClientInfo } from "./harness.js";
import { log } from "./log.js";

export const PROTOCOL_VERSIONS = ["v0"] as const;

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
  builtin_tools: boolean;
  model_credential: ModelCredential | null;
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
 * variable, as a placeholder, and git reading the config the runner writes each turn.
 */
export function harnessEnv(base: NodeJS.ProcessEnv, credential: ModelCredential | null, gitConfig: string): NodeJS.ProcessEnv {
  const env = { ...base };
  for (const name of Object.values(CREDENTIAL_ENV)) delete env[name];
  if (credential) env[CREDENTIAL_ENV[credential]] = "placeholder";
  env.GIT_CONFIG_GLOBAL = gitConfig;
  return env;
}

type PersistedSession = SessionConfig & { acp_session_id: string | null };

type TurnState = "running" | "completed" | "failed";

type Turn = {
  turn_id: string;
  state: TurnState;
  started_seq: number;
  stop_reason?: StopReason;
  error?: string;
  cancelRequested?: boolean;
};

type Outcome = RequestPermissionOutcome;

type PendingPermission = {
  turn_id: string | undefined;
  params: RequestPermissionRequest;
  finish(outcome: Outcome, by: "core" | "timeout" | "cancel" | "harness"): void;
};

type HarnessState = "stopped" | "starting" | "ready" | "failed";

export class Runner {
  private session: PersistedSession | null = null;
  private harness: Harness | null = null;
  private harnessStarting: Promise<Harness> | null = null;
  private harnessState: HarnessState = "stopped";
  private harnessError: string | undefined;
  private loading = false;
  private wakeCount = 0;
  private activeTurnId: string | null = null;
  private readonly turns = new Map<string, Turn>();
  private readonly pending = new Map<string, PendingPermission>();
  private readonly resolved = new Map<string, Outcome>();
  private readonly sessionFile: string;
  private readonly gitConfig: string;

  constructor(
    private readonly config: Config,
    private readonly events: EventLog,
    private readonly clientInfo: ClientInfo,
  ) {
    this.sessionFile = path.join(config.stateDir, "session.json");
    this.gitConfig = path.join(config.stateDir, "gitconfig");
  }

  /** Rebuilds state from disk after a (cold) start. */
  recover(): void {
    for (const event of this.events.all()) {
      const turnId = event.turn_id;
      if (event.type === "wake") this.wakeCount = event.wake_count as number;
      if (!turnId) continue;
      if (event.type === "turn_started") {
        this.turns.set(turnId, { turn_id: turnId, state: "running", started_seq: event.seq });
      } else if (event.type === "turn_completed") {
        const turn = this.turns.get(turnId);
        if (turn) Object.assign(turn, { state: "completed", stop_reason: event.stop_reason });
      } else if (event.type === "turn_failed") {
        const turn = this.turns.get(turnId);
        if (turn) Object.assign(turn, { state: "failed", error: event.error });
      }
    }
    for (const turn of this.turns.values()) {
      if (turn.state === "running") this.failTurn(turn, "the runner restarted during the turn");
    }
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
      runner_version: this.clientInfo.version,
      harness: this.session?.harness ?? null,
      harness_info: this.harness?.agentInfo ?? null,
      harness_state: this.harnessState,
      harness_error: this.harnessError ?? null,
      session_state: this.session ? (this.session.acp_session_id ? "created" : "configured") : "unconfigured",
      acp_session_id: this.session?.acp_session_id ?? null,
      active_turn_id: this.activeTurnId,
      wake_count: this.wakeCount,
      last_seq: this.events.lastSeq,
    };
  }

  async configureSession(body: unknown): Promise<Record<string, unknown>> {
    const wanted = parseSessionConfig(body);
    if (this.session) {
      if (!sameConfig(this.session, wanted)) {
        throw new HttpError(409, "session_conflict", "the session is already configured differently", {
          session: configOf(this.session),
        });
      }
    } else {
      this.session = { ...wanted, acp_session_id: null };
      this.persistSession();
    }
    try {
      await this.ensureHarness();
    } catch (err) {
      throw new HttpError(502, "harness_failed", (err as Error).message);
    }
    return this.info();
  }

  startTurn(body: unknown): { status: number; body: Record<string, unknown> } {
    const req = parseTurn(body);
    const existing = this.turns.get(req.turn_id);
    if (existing) return { status: 202, body: turnView(existing) };
    if (!this.session) throw new HttpError(409, "session_not_configured", "PUT /v0/session first");
    if (this.activeTurnId) {
      throw new HttpError(409, "busy", "another turn is running", { active_turn_id: this.activeTurnId });
    }
    const started = this.events.append("turn_started", {
      turn_id: req.turn_id,
      principal: req.principal,
      prompt: req.prompt,
    });
    writeGitConfig(this.gitConfig, req.git);
    const turn: Turn = { turn_id: req.turn_id, state: "running", started_seq: started.seq };
    this.turns.set(turn.turn_id, turn);
    this.activeTurnId = turn.turn_id;
    void this.runTurn(turn, req.prompt);
    return { status: 202, body: turnView(turn) };
  }

  async cancelTurn(turnId: string): Promise<{ status: number; body: Record<string, unknown> }> {
    const turn = this.turns.get(turnId);
    if (!turn) throw new HttpError(404, "turn_not_found", `no turn ${turnId}`);
    if (turn.state !== "running") return { status: 200, body: turnView(turn) };
    turn.cancelRequested = true;
    for (const [, pending] of this.pending) {
      if (pending.turn_id === turnId) pending.finish({ outcome: "cancelled" }, "cancel");
    }
    if (this.harness?.alive && this.session?.acp_session_id) {
      await this.harness.cancel(this.session.acp_session_id);
    }
    return { status: 202, body: turnView(turn) };
  }

  answerPermission(requestId: string, body: unknown): Record<string, unknown> {
    const optionId = (body as { option_id?: unknown } | null)?.option_id;
    if (typeof optionId !== "string" || !optionId) throw new HttpError(400, "bad_request", "option_id is required");
    const done = this.resolved.get(requestId);
    if (done) {
      if (done.outcome === "selected" && done.optionId === optionId) return { request_id: requestId, outcome: done };
      throw new HttpError(409, "already_resolved", "the permission request was already resolved", {
        outcome: done,
      });
    }
    const pending = this.pending.get(requestId);
    if (!pending) throw new HttpError(404, "permission_not_found", `no pending permission request ${requestId}`);
    if (!pending.params.options.some((o) => o.optionId === optionId)) {
      throw new HttpError(400, "unknown_option", `option ${optionId} was not offered`);
    }
    const outcome: Outcome = { outcome: "selected", optionId };
    pending.finish(outcome, "core");
    return { request_id: requestId, outcome };
  }

  shutdown(): void {
    this.harness?.kill();
  }

  private async runTurn(turn: Turn, prompt: ContentBlock[]): Promise<void> {
    try {
      const harness = await this.ensureHarness();
      if (turn.cancelRequested) {
        this.completeTurn(turn, "cancelled");
        return;
      }
      const res = await harness.prompt({ sessionId: this.session!.acp_session_id!, prompt });
      this.completeTurn(turn, res.stopReason);
    } catch (err) {
      this.failTurn(turn, (err as Error).message);
    }
  }

  private completeTurn(turn: Turn, stopReason: StopReason): void {
    Object.assign(turn, { state: "completed", stop_reason: stopReason });
    this.events.append("turn_completed", { turn_id: turn.turn_id, stop_reason: stopReason });
    if (this.activeTurnId === turn.turn_id) this.activeTurnId = null;
  }

  private failTurn(turn: Turn, error: string): void {
    Object.assign(turn, { state: "failed", error });
    this.events.append("turn_failed", { turn_id: turn.turn_id, error });
    if (this.activeTurnId === turn.turn_id) this.activeTurnId = null;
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
    const loading = session.acp_session_id !== null;
    let self: Harness | undefined;
    try {
      mkdirSync(session.cwd, { recursive: true });
      if (!this.activeTurnId) writeGitConfig(this.gitConfig, null);
      const env = harnessEnv(process.env, session.model_credential ?? null, this.gitConfig);
      self = await Harness.start(this.config.harnessCommands[session.harness], session.cwd, env, this.clientInfo, {
        onUpdate: (params) => this.onUpdate(params),
        onPermission: (params, signal) => this.onPermission(params, signal),
        onExit: (code, signal) => this.onHarnessExit(self, code, signal),
      });
      let options: SessionConfigOption[] | null | undefined;
      if (loading) {
        if (!self.canLoadSession) throw new Error("the harness does not support session/load");
        this.loading = true;
        try {
          const res = await self.loadSession({
            sessionId: session.acp_session_id!,
            cwd: session.cwd,
            mcpServers: session.mcp_servers,
            ...systemPromptParam(self, session),
            ...harnessMeta(session),
          });
          options = res.configOptions;
        } finally {
          this.loading = false;
        }
      } else {
        const res = await self.newSession({
          cwd: session.cwd,
          mcpServers: session.mcp_servers,
          ...systemPromptParam(self, session),
          ...harnessMeta(session),
        });
        session.acp_session_id = res.sessionId;
        this.persistSession();
        options = res.configOptions;
      }
      if (session.model) await applyModel(self, session.acp_session_id!, session.model, options);
    } catch (err) {
      self?.kill();
      this.harnessState = "failed";
      this.harnessError = (err as Error).message;
      throw err;
    }
    this.harness = self;
    this.harnessState = "ready";
    if (loading) {
      this.events.append("harness_restarted", {
        acp_session_id: session.acp_session_id,
        harness: session.harness,
        harness_info: self.agentInfo ?? null,
      });
    }
    log("info", "harness ready", { pid: self.pid, loaded: loading });
    return self;
  }

  private onHarnessExit(self: Harness | undefined, code: number | null, signal: NodeJS.Signals | null): void {
    log("warn", "harness exited", { code, signal });
    for (const [, pending] of this.pending) pending.finish({ outcome: "cancelled" }, "harness");
    if (self && this.harness === self) {
      this.harness = null;
      this.harnessState = "stopped";
    }
  }

  private onUpdate(params: SessionNotification): void {
    // session/load replays history we already logged.
    if (this.loading || params.sessionId !== this.session?.acp_session_id) return;
    this.events.append("acp_update", { turn_id: this.activeTurnId ?? undefined, acp: params }, { sync: false });
  }

  private onPermission(params: RequestPermissionRequest, signal: AbortSignal): Promise<RequestPermissionResponse> {
    const requestId = randomUUID();
    const turnId = this.activeTurnId ?? undefined;
    this.events.append("permission_request", { turn_id: turnId, request_id: requestId, acp: params });
    return new Promise((resolve) => {
      const finish = (outcome: Outcome, by: string) => {
        if (!this.pending.delete(requestId)) return;
        clearTimeout(timer);
        this.resolved.set(requestId, outcome);
        this.events.append("permission_resolved", { turn_id: turnId, request_id: requestId, outcome, by });
        resolve({ outcome });
      };
      const timer = setTimeout(() => finish(rejectOutcome(params), "timeout"), this.config.permissionTimeoutMs);
      signal.addEventListener("abort", () => finish({ outcome: "cancelled" }, "harness"), { once: true });
      this.pending.set(requestId, { turn_id: turnId, params, finish });
    });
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

function rejectOutcome(params: RequestPermissionRequest): Outcome {
  const option =
    params.options.find((o) => o.kind === "reject_once") ?? params.options.find((o) => o.kind === "reject_always");
  return option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" };
}

async function applyModel(
  harness: Harness,
  sessionId: string,
  model: string,
  options: SessionConfigOption[] | null | undefined,
): Promise<void> {
  const option = options?.find((o) => o.type === "select" && (o.category === "model" || o.id === "model"));
  if (!option) throw new Error("the harness exposes no model config option");
  if (option.type === "select" && option.currentValue === model) return;
  await harness.setConfigOption(sessionId, option.id, model);
}

function configOf(s: SessionConfig): SessionConfig {
  return {
    harness: s.harness,
    model: s.model,
    cwd: s.cwd,
    mcp_servers: s.mcp_servers,
    system_prompt: s.system_prompt ?? null,
    builtin_tools: s.builtin_tools ?? true,
    model_credential: s.model_credential ?? null,
  };
}

function sameConfig(a: SessionConfig, b: SessionConfig): boolean {
  return JSON.stringify(configOf(a)) === JSON.stringify(configOf(b));
}

function turnView(turn: Turn): Record<string, unknown> {
  return {
    turn_id: turn.turn_id,
    state: turn.state,
    started_seq: turn.started_seq,
    stop_reason: turn.stop_reason ?? null,
    error: turn.error ?? null,
  };
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseSessionConfig(body: unknown): SessionConfig {
  if (!isObject(body)) throw new HttpError(400, "bad_request", "expected a JSON object");
  const { harness, model, cwd, mcp_servers, system_prompt, builtin_tools, model_credential } = body;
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
  if (builtin_tools === false && !HARNESS_TOOLS_OFF[harness as HarnessName]) {
    throw new HttpError(400, "unsupported", `builtin_tools: false is not supported for ${harness} yet`);
  }
  return {
    harness: harness as HarnessName,
    model: (model as string | undefined) || null,
    cwd,
    mcp_servers: (mcp_servers ?? []) as McpServer[],
    system_prompt: (system_prompt as string | undefined) || null,
    builtin_tools: builtin_tools !== false,
    model_credential: (model_credential as ModelCredential | undefined) ?? null,
  };
}

/** How each harness turns off its own tools, leaving only MCP servers. */
const HARNESS_TOOLS_OFF: Partial<Record<HarnessName, Record<string, unknown>>> = {
  "claude-code": { claudeCode: { options: { tools: [] } } },
};

function harnessMeta(session: SessionConfig): { _meta?: Record<string, unknown> } {
  if (session.builtin_tools !== false) return {};
  return { _meta: HARNESS_TOOLS_OFF[session.harness] };
}

/** ACP's `systemPrompt` in append mode. A harness that doesn't advertise it fails the session. */
function systemPromptParam(harness: Harness, session: SessionConfig): { systemPrompt?: SystemPrompt } {
  if (!session.system_prompt) return {};
  if (!harness.supportsSystemPrompt) throw new Error("the harness does not support an appended system prompt");
  return { systemPrompt: { mode: "append", content: [{ type: "text", text: session.system_prompt }] } };
}

function parseTurn(body: unknown): { turn_id: string; principal: unknown; prompt: ContentBlock[]; git: GitIdentity | null } {
  if (!isObject(body)) throw new HttpError(400, "bad_request", "expected a JSON object");
  const { turn_id, principal, prompt } = body;
  if (typeof turn_id !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(turn_id)) {
    throw new HttpError(400, "bad_request", "turn_id must be 1-128 characters of [A-Za-z0-9._:-]");
  }
  if (!isObject(principal) || typeof principal.id !== "string") {
    throw new HttpError(400, "bad_request", "principal.id is required");
  }
  if (!Array.isArray(prompt) || prompt.length === 0 || !prompt.every(isObject)) {
    throw new HttpError(400, "bad_request", "prompt must be a non-empty array of ACP content blocks");
  }
  return { turn_id, principal, prompt: prompt as ContentBlock[], git: parseGitIdentity(body.git) };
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
