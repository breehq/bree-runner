import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { log } from "./log.js";
import { HttpError } from "./runner.js";

/**
 * A workspace's own processes, beside the harness (ADR 0016): an environment's
 * services, started and kept running so a snapshot captures them, and commands
 * such as the warm stage's migrations and seeds.
 */

type ServiceSpec = { run: string; ready: string; env?: Record<string, string> };
type ServiceState = { spec: ServiceSpec; child: ChildProcess; ready: boolean; exited: number | null };

const READY_TIMEOUT_MS = 120_000;
const WORKDIR = existsSync("/workspace") ? "/workspace" : process.cwd();
const OUTPUT_LIMIT = 1 << 20;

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
export function runCommand(command: string, opts: { env?: Record<string, string>; cwd?: string; timeoutMs?: number }): Promise<{ exit_code: number | null; output: string; seconds: number; timed_out: boolean }> {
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

export class Workload {
  private services = new Map<string, ServiceState>();

  /** Starts the named services that aren't running, then waits until each is ready. */
  async startServices(body: unknown): Promise<{ services: Record<string, { ready: boolean; exited: number | null }> }> {
    if (typeof body !== "object" || body === null || typeof (body as any).services !== "object") {
      throw new HttpError(400, "bad_request", "services is required");
    }
    const specs = (body as { services: Record<string, unknown> }).services;
    for (const [name, raw] of Object.entries(specs)) {
      if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(name)) throw new HttpError(400, "bad_request", `invalid service name ${name}`);
      const r = raw as Record<string, unknown>;
      const spec: ServiceSpec = { run: str(r?.run, `${name}.run`), ready: str(r?.ready, `${name}.ready`), env: parseEnv(r?.env, `${name}.env`) };
      const current = this.services.get(name);
      if (current && current.exited === null) continue;
      this.start(name, spec);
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
    const child = spawn("/bin/sh", ["-c", spec.run], {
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
      const check = await runCommand(s.spec.ready, { env: s.spec.env, timeoutMs: 10_000 });
      if (check.exit_code === 0) {
        s.ready = true;
        log("info", "service ready", { service: name });
        return;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new HttpError(504, "service_not_ready", `service ${name} wasn't ready within ${READY_TIMEOUT_MS / 1000}s`);
  }

  /** Runs one command to completion, such as the warm stage's. */
  async exec(body: unknown): Promise<{ exit_code: number | null; output: string; seconds: number; timed_out: boolean }> {
    const b = (body ?? {}) as Record<string, unknown>;
    const command = str(b.command, "command");
    const timeout = b.timeout_s === undefined ? 1800 : Number(b.timeout_s);
    if (!Number.isFinite(timeout) || timeout <= 0) throw new HttpError(400, "bad_request", "timeout_s must be a positive number");
    const result = await runCommand(command, { env: parseEnv(b.env, "env"), cwd: typeof b.cwd === "string" ? b.cwd : undefined, timeoutMs: timeout * 1000 });
    log("info", "exec finished", { exit_code: result.exit_code, seconds: result.seconds, timed_out: result.timed_out });
    return result;
  }
}
