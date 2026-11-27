import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { idKey, isMessage, isResponse, type Message, type Response } from "./jsonrpc.js";
import { log } from "./log.js";

export type HarnessHandlers = {
  /** Every message the harness sends, answers to the runner's own requests included. */
  onMessage(message: Message): void;
  onExit(code: number | null, signal: NodeJS.Signals | null): void;
};

export type ClientInfo = { name: string; version: string };

export const RUNNER_ID_PREFIX = "runner:";

/** One harness adapter process, speaking newline-delimited JSON-RPC over stdio. */
export class Harness {
  private nextId = 1;
  private readonly waiting = new Map<string, { resolve(r: Response): void }>();

  private constructor(private readonly child: ChildProcess) {}

  static async start(command: string[], cwd: string, env: NodeJS.ProcessEnv, handlers: HarnessHandlers): Promise<Harness> {
    const [bin, ...args] = command;
    if (!bin) throw new Error("empty harness command");
    const child = spawn(bin, args, { cwd, env, stdio: ["pipe", "pipe", "inherit"] });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    const harness = new Harness(child);
    child.stdin!.on("error", (err) => log("warn", "harness stdin", { error: err.message }));
    createInterface({ input: child.stdout! }).on("line", (line) => harness.receive(line, handlers));
    child.once("exit", (code, signal) => {
      for (const [, w] of harness.waiting) w.resolve({ jsonrpc: "2.0", id: null, error: { code: -32603, message: "the harness exited" } });
      harness.waiting.clear();
      handlers.onExit(code, signal);
    });
    return harness;
  }

  private receive(line: string, handlers: HarnessHandlers): void {
    if (!line.trim()) return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      log("warn", "the harness sent a line that isn't JSON", { line: line.slice(0, 200) });
      return;
    }
    if (!isMessage(message)) {
      log("warn", "the harness sent something that isn't JSON-RPC 2.0", { line: line.slice(0, 200) });
      return;
    }
    handlers.onMessage(message);
    if (isResponse(message)) {
      const key = idKey(message.id);
      const w = this.waiting.get(key);
      if (w) {
        this.waiting.delete(key);
        w.resolve(message);
      }
    }
  }

  get alive(): boolean {
    return this.child.exitCode === null && this.child.signalCode === null;
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  send(message: Message): void {
    this.child.stdin!.write(JSON.stringify(message) + "\n");
  }

  /** A request of the runner's own. Its id can't collide with the core's: the core may not use the prefix. */
  async request<T>(method: string, params: unknown, logSent: (m: Message) => void): Promise<T> {
    const id = `${RUNNER_ID_PREFIX}${this.nextId++}`;
    const message: Message = { jsonrpc: "2.0", id, method, params };
    const answered = new Promise<Response>((resolve) => this.waiting.set(idKey(id), { resolve }));
    logSent(message);
    this.send(message);
    const res = await answered;
    if (res.error) throw new Error(`${method}: ${res.error.message} (${res.error.code})`);
    return res.result as T;
  }

  kill(): void {
    if (this.alive) this.child.kill("SIGKILL");
  }
}
