import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { connect } from "node:net";
import type { EventLog } from "./eventlog.js";
import { log } from "./log.js";
import { HttpError } from "./runner.js";

/**
 * A workspace's own processes, beside the harness (ADR 0016): an environment's
 * services, started and kept running so a snapshot captures them, and commands
 * such as the warm stage's last check (ADR 0023). A service without `run` is a
 * container beside the workspace (ADR 0021): the runner only waits for it.
 */

type ServiceSpec = { run?: string; ready?: string; port?: number; env?: Record<string, string> };
type ServiceState = { spec: ServiceSpec; child: ChildProcess | null; ready: boolean; exited: number | null };

const READY_TIMEOUT_MS = 120_000;
const WORKDIR = existsSync("/workspace") ? "/workspace" : process.cwd();
const OUTPUT_LIMIT = 1 << 20;

export type ExecResult = { exit_code: number | null; output: string; seconds: number; timed_out: boolean; interrupted?: boolean };
type ExecRequest = { command: string; env: Record<string, string>; cwd: string | null; timeout_s: number };
type Exec = { request: ExecRequest; result: ExecResult | null; done: Promise<ExecResult> };

function parseEnv(v: unknown, where: string): Record<string, string> {
  if (v === undefined || v === null) return {};
  if (typeof v !== "object" || Array.isArray(v)) throw new HttpError(400, "bad_request", `${where} must be an object`);
  for (const [k, val] of Object.entries(v)) {
    if (typeof val !== "string") throw new HttpError(400, "bad_request", `${where}.${k} must be a string`);
  }
  return v as Record<string, string>;
}

function str(v: unknown, where: string): string {
  if (typeof v !== "string" || v.trim() === "") throw new HttpError(400, "bad_request", `${where} is required`);
  return v;
}

/** Runs `command` with `sh -c`, returning its exit code and combined output. */
export function runCommand(command: string, opts: { env?: Record<string, string>; cwd?: string; timeoutMs?: number }): Promise<ExecResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn("/bin/sh", ["-c", command], {
      cwd: opts.cwd ?? WORKDIR,
      env: { ...process.env, ...opts.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let truncated = false;
    const take = (chunk: Buffer) => {
      if (output.length < OUTPUT_LIMIT) output += chunk.toString("utf8");
      else truncated = true;
    };
    child.stdout!.on("data", take);
    child.stderr!.on("data", take);
    let timedOut = false;
    const timer = opts.timeoutMs ? setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, opts.timeoutMs) : null;
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      resolve({ exit_code: code, output: truncated ? output + "\n[output truncated]" : output, seconds: (Date.now() - started) / 1000, timed_out: timedOut });
    });
    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      resolve({ exit_code: null, output: String(err), seconds: (Date.now() - started) / 1000, timed_out: false });
    });
  });
}

function parseExec(b: Record<string, unknown>): ExecRequest {
  const command = str(b.command, "command");
  const timeout = b.timeout_s === undefined ? 1800 : Number(b.timeout_s);
  if (!Number.isFinite(timeout) || timeout <= 0) throw new HttpError(400, "bad_request", "timeout_s must be a positive number");
  return { command, env: parseEnv(b.env, "env"), cwd: typeof b.cwd === "string" ? b.cwd : null, timeout_s: timeout };
}

function parseService(name: string, raw: unknown): ServiceSpec {
  const r = (raw ?? {}) as Record<string, unknown>;
  const spec: ServiceSpec = { env: parseEnv(r.env, `${name}.env`) };
  if (r.run !== undefined) spec.run = str(r.run, `${name}.run`);
  if (r.ready !== undefined) spec.ready = str(r.ready, `${name}.ready`);
  if (r.port !== undefined) {
    if (!Number.isInteger(r.port) || (r.port as number) < 1 || (r.port as number) > 65535) {
      throw new HttpError(400, "bad_request", `${name}.port must be a port number`);
    }
    spec.port = r.port as number;
  }
  if (!spec.ready && !spec.port) throw new HttpError(400, "bad_request", `${name} needs ready or port`);
  return spec;
}

/** Whether something accepts TCP connections on localhost:port. */
function accepts(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(2_000, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

export class Workload {
  private services = new Map<string, ServiceState>();
  private readonly execs = new Map<string, Exec>();

  constructor(private readonly events: EventLog) {}

  /** Starts the named services that aren't running, then waits until each is ready. */
  async startServices(body: unknown): Promise<{ services: Record<string, { ready: boolean; exited: number | null }> }> {
    if (typeof body !== "object" || body === null || typeof (body as any).services !== "object") {
      throw new HttpError(400, "bad_request", "services is required");
    }
    const specs = (body as { services: Record<string, unknown> }).services;
    for (const [name, raw] of Object.entries(specs)) {
      if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(name)) throw new HttpError(400, "bad_request", `invalid service name ${name}`);
      const spec = parseService(name, raw);
      const current = this.services.get(name);
      if (current && current.exited === null) continue;
      this.events.append("service_started", { service: name, spec });
      if (spec.run) this.start(name, spec);
      else this.services.set(name, { spec, child: null, ready: false, exited: null });
    }
    await Promise.all(Object.keys(specs).map((name) => this.waitReady(name)));
    return this.status();
  }

  status(): { services: Record<string, { ready: boolean; exited: number | null }> } {
    const out: Record<string, { ready: boolean; exited: number | null }> = {};
    for (const [name, s] of this.services) out[name] = { ready: s.ready, exited: s.exited };
    return { services: out };
  }

  private start(name: string, spec: ServiceSpec): void {
    const child = spawn("/bin/sh", ["-c", spec.run!], {
      cwd: WORKDIR,
      env: { ...process.env, ...spec.env },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    const state: ServiceState = { spec, child, ready: false, exited: null };
    this.services.set(name, state);
    const relay = (stream: string) => (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split("\n")) if (line) log("info", "service output", { service: name, stream, line });
    };
    child.stdout!.on("data", relay("stdout"));
    child.stderr!.on("data", relay("stderr"));
    child.on("exit", (code, signal) => {
      state.exited = code ?? (signal ? 128 : 1);
      state.ready = false;
      log("warn", "service exited", { service: name, code, signal });
    });
    log("info", "service started", { service: name, pid: child.pid });
  }

  private async waitReady(name: string): Promise<void> {
    const s = this.services.get(name)!;
    const deadline = Date.now() + READY_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (s.exited !== null) throw new HttpError(502, "service_exited", `service ${name} exited with ${s.exited} before it was ready`);
      if (await this.isReady(s.spec)) {
        s.ready = true;
        log("info", "service ready", { service: name });
        return;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new HttpError(504, "service_not_ready", `service ${name} wasn't ready within ${READY_TIMEOUT_MS / 1000}s`);
  }

  private async isReady(spec: ServiceSpec): Promise<boolean> {
    if (spec.port && !(await accepts(spec.port))) return false;
    if (spec.ready) return (await runCommand(spec.ready, { env: spec.env, timeoutMs: 10_000 })).exit_code === 0;
    return true;
  }

  /**
   * Runs one command to completion, such as the warm stage's. With an `id` it
   * runs once: a repeat waits for the same execution, or returns its outcome.
   */
  async exec(body: unknown): Promise<ExecResult & { id?: string }> {
    const b = (body ?? {}) as Record<string, unknown>;
    const request = parseExec(b);
    if (b.id === undefined) return this.run(request);
    if (typeof b.id !== "string" || !/^[\x21-\x7e]{1,200}$/.test(b.id)) {
      throw new HttpError(400, "bad_request", "id must be 1 to 200 printable ASCII characters");
    }
    const id = b.id;
    const known = this.execs.get(id);
    if (known) {
      if (JSON.stringify(known.request) !== JSON.stringify(request)) {
        throw new HttpError(409, "exec_conflict", `exec ${id} was submitted with a different request`);
      }
      return { id, ...(await known.done) };
    }
    this.events.append("exec_started", { id, request });
    const exec = { request, result: null } as Exec;
    exec.done = this.run(request).then((result) => {
      exec.result = result;
      this.events.append("exec_finished", { id, result });
      return result;
    });
    this.execs.set(id, exec);
    return { id, ...(await exec.done) };
  }

  execStatus(id: string): { id: string; state: "running" | "finished"; result: ExecResult | null } {
    const exec = this.execs.get(id);
    if (!exec) throw new HttpError(404, "exec_not_found", `no exec with id ${id}`);
    return { id, state: exec.result ? "finished" : "running", result: exec.result };
  }

  /**
   * The service listening on `port`, once it's ready: one still starting, as
   * after a cold boot, is waited for.
   */
  async serviceOn(port: number): Promise<string> {
    for (const [name, s] of this.services) {
      if (s.spec.port !== port) continue;
      if (!s.ready) await this.waitReady(name);
      return name;
    }
    throw new HttpError(404, "service_not_found", `no service listens on port ${port}`);
  }

  /**
   * Rebuilds keyed execs from the log, finishing one a cold start cut off as
   * interrupted, and starts again the command services the log says were
   * running: a cold boot keeps files but not processes.
   */
  recover(): void {
    const services = new Map<string, ServiceSpec>();
    for (const e of this.events.all()) {
      if (e.type === "service_started") {
        services.set(e.service as string, e.spec as ServiceSpec);
      } else if (e.type === "exec_started") {
        this.execs.set(e.id as string, { request: e.request as ExecRequest, result: null } as Exec);
      } else if (e.type === "exec_finished") {
        const exec = this.execs.get(e.id as string);
        if (exec) exec.result = e.result as ExecResult;
      }
    }
    for (const [id, exec] of this.execs) {
      if (!exec.result) {
        exec.result = { exit_code: null, output: "the runner restarted before the command finished", seconds: 0, timed_out: false, interrupted: true };
        this.events.append("exec_finished", { id, result: exec.result });
      }
      exec.done = Promise.resolve(exec.result);
    }
    for (const [name, spec] of services) {
      if (spec.run) this.start(name, spec);
      else this.services.set(name, { spec, child: null, ready: false, exited: null });
      this.waitReady(name).catch((err: Error) => log("error", "service didn't come back", { service: name, error: err.message }));
    }
  }

  private async run(r: ExecRequest): Promise<ExecResult> {
    const result = await runCommand(r.command, { env: r.env, cwd: r.cwd ?? undefined, timeoutMs: r.timeout_s * 1000 });
    log("info", "exec finished", { exit_code: result.exit_code, seconds: result.seconds, timed_out: result.timed_out });
    return result;
  }
}
