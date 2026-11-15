import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { exportSPKI, generateKeyPair, SignJWT } from "jose";

type CryptoKey = Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];

const here = path.dirname(fileURLToPath(import.meta.url));
export const MAIN = path.join(here, "..", "src", "main.js");
export const FAKE_AGENT = path.join(here, "fake-agent.js");
export const ACTOR = "test-space/actor-1";

export type Keys = { privateKey: CryptoKey; publicPem: string };

export async function keys(): Promise<Keys> {
  const { privateKey, publicKey } = await generateKeyPair("EdDSA", { crv: "Ed25519" });
  return { privateKey, publicPem: await exportSPKI(publicKey) };
}

export async function token(
  k: Keys,
  opts: { aud?: string; expIn?: number; jti?: string; key?: CryptoKey } = {},
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({})
    .setProtectedHeader({ alg: "EdDSA" })
    .setAudience(opts.aud ?? ACTOR)
    .setIssuedAt(now)
    .setExpirationTime(now + (opts.expIn ?? 120))
    .setJti(opts.jti ?? randomUUID())
    .sign(opts.key ?? k.privateKey);
}

export function tempDir(prefix: string): string {
  return mkdtempSync(path.join(process.env.RUNNER_TEST_TMP ?? tmpdir(), `${prefix}-`));
}

export type RunningRunner = {
  proc: ChildProcess;
  base: string;
  stderr: () => string;
  kill(signal?: NodeJS.Signals): Promise<void>;
};

export async function startRunner(stateDir: string, k: Keys, env: Record<string, string> = {}): Promise<RunningRunner> {
  const proc = spawn(process.execPath, [MAIN], {
    env: {
      ...process.env,
      BREE_RUNNER_PORT: "0",
      BREE_RUNNER_HOST: "127.0.0.1",
      BREE_STATE_DIR: stateDir,
      BREE_ACTOR_ID: ACTOR,
      BREE_CORE_PUBLIC_KEY: k.publicPem,
      BREE_HARNESS_CMD_CLAUDE_CODE: JSON.stringify([process.execPath, FAKE_AGENT]),
      BREE_HARNESS_CMD_CODEX: JSON.stringify([process.execPath, FAKE_AGENT]),
      FAKE_AGENT_STATE_DIR: path.join(stateDir, "..", "fake-agent"),
      ...env,
    },
    stdio: ["ignore", "inherit", "pipe"],
  });
  let err = "";
  const port = await new Promise<number>((resolve, reject) => {
    proc.stderr!.on("data", (d: Buffer) => {
      err += d.toString();
      const m = err.match(/"msg":"listening","port":(\d+)/);
      if (m) resolve(Number(m[1]));
    });
    proc.once("exit", (code) => reject(new Error(`runner exited ${code}: ${err}`)));
  });
  return {
    proc,
    base: `http://127.0.0.1:${port}`,
    stderr: () => err,
    kill: (signal = "SIGKILL") =>
      new Promise((resolve) => {
        if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
        proc.once("exit", () => resolve());
        proc.kill(signal);
      }),
  };
}

export type Client = {
  req(method: string, p: string, body?: unknown, headers?: Record<string, string>): Promise<{ status: number; body: any }>;
  events(after: number, wait?: number): Promise<any[]>;
  waitFor(pred: (e: any) => boolean, after?: number, timeoutMs?: number): Promise<{ event: any; all: any[] }>;
};

export function client(r: RunningRunner, k: Keys): Client {
  const c: Client = {
    async req(method, p, body, headers = {}) {
      const res = await fetch(r.base + p, {
        method,
        headers: {
          authorization: `Bearer ${await token(k)}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : null };
    },
    async events(after, wait = 0) {
      const res = await fetch(`${r.base}/v0/events?after=${after}&wait=${wait}`, {
        headers: { authorization: `Bearer ${await token(k)}` },
      });
      if (res.status !== 200) throw new Error(`events: ${res.status} ${await res.text()}`);
      return (await res.text()).split("\n").filter(Boolean).map((l) => JSON.parse(l));
    },
    async waitFor(pred, after = 0, timeoutMs = 10_000) {
      const deadline = Date.now() + timeoutMs;
      const all: any[] = [];
      let cursor = after;
      while (Date.now() < deadline) {
        const batch = await c.events(cursor, 0.2);
        for (const e of batch) {
          all.push(e);
          cursor = e.seq;
          if (pred(e)) return { event: e, all };
        }
      }
      throw new Error(`timed out waiting for event; saw ${JSON.stringify(all.map((e) => e.type))}\n${r.stderr()}`);
    },
  };
  return c;
}

export const text = (s: string) => [{ type: "text", text: s }];
export const principal = { id: "u-1", display_name: "Ada" };
export const agentText = (events: any[]) =>
  events
    .filter((e) => e.type === "acp_update" && e.acp.update.sessionUpdate === "agent_message_chunk")
    .map((e) => e.acp.update.content.text)
    .join("");
