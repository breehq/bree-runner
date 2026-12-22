#!/usr/bin/env node
// A scripted ACP v2 agent for tests. Prompt keywords: "permission", "slow", "crash".
// A prompt sent while work runs steers it: the work reports it, then ends.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { agent, ndJsonStream, RequestError, type AgentContext } from "@agentclientprotocol/sdk/experimental/v2";

type Stored = { cwd: string; model: string; history: string[]; resumes: number; system?: string | null; meta?: unknown; mcp?: unknown };
type Block = { type: string; text?: string };

const stateDir = process.env.FAKE_AGENT_STATE_DIR ?? path.join(process.cwd(), ".fake-agent");
mkdirSync(stateDir, { recursive: true });
const file = (id: string) => path.join(stateDir, `${id}.json`);
const read = (id: string): Stored => JSON.parse(readFileSync(file(id), "utf8")) as Stored;
const write = (id: string, s: Stored) => writeFileSync(file(id), JSON.stringify(s));

type Work = { cancel: AbortController; steering: string[] };
const working = new Map<string, Work>();
const keys = new Map<string, string>();

const configOptions = (model: string) => [
  {
    configId: "model",
    name: "Model",
    category: "model",
    type: "select" as const,
    currentValue: model,
    options: [
      { value: "fake-small", name: "Fake small" },
      { value: "fake-large", name: "Fake large" },
    ],
  },
];

const textOf = (blocks: Block[]) => blocks.map((b) => (b.type === "text" ? b.text : "")).join("");
const systemText = (p: { mode: string; content: Block[] } | null | undefined) => (p ? `${p.mode}:${textOf(p.content)}` : null);
const update = (ctx: AgentContext, sessionId: string, u: Record<string, unknown>) =>
  ctx.notify("session/update", { sessionId, update: u } as never);
const chunk = (text: string) => ({ sessionUpdate: "agent_message_chunk", messageId: "m-" + randomUUID(), content: { type: "text", text } });
const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
  });

async function work(ctx: AgentContext, sessionId: string, prompt: string, w: Work): Promise<void> {
  const s = read(sessionId);
  await update(ctx, sessionId, { sessionUpdate: "state_update", state: "running" });
  let stopReason = "end_turn";
  try {
    if (prompt.includes("crash")) process.exit(3);
    await update(ctx, sessionId, chunk("Hello "));
    await update(ctx, sessionId, chunk(`from fake (model=${s.model} history=${s.history.length} resumes=${s.resumes})`));
    if (prompt.includes("system")) await update(ctx, sessionId, chunk(` system=${s.system ?? "none"}`));
    if (prompt.includes("meta")) await update(ctx, sessionId, chunk(` meta=${JSON.stringify(s.meta)}`));
    if (prompt.includes("mcp")) {
      const vars = ["MCP_TOOL_TIMEOUT", "CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT", "CODEX_CONFIG"];
      const env = Object.fromEntries(vars.filter((v) => process.env[v]).map((v) => [v, process.env[v]]));
      await update(ctx, sessionId, chunk(` mcp=${JSON.stringify({ servers: s.mcp ?? null, env })}`));
    }
    if (prompt.includes("gitconfig")) await update(ctx, sessionId, chunk(` gitconfig=${process.env.GIT_CONFIG_GLOBAL}`));
    if (prompt.includes("credential")) {
      const vars = ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY"].filter((v) => process.env[v] !== undefined);
      await update(ctx, sessionId, chunk(` env=${vars.map((v) => `${v}:${process.env[v]}`).join(",") || "none"}`));
    }
    await update(ctx, sessionId, { sessionUpdate: "tool_call_update", toolCallId: "call-1", title: "Read README", kind: "read", status: "pending" });
    if (prompt.includes("permission")) {
      const res = (await ctx.request("session/request_permission", {
        sessionId,
        title: "Read README",
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "reject", name: "Reject", kind: "reject_once" },
        ],
      } as never)) as { outcome: { outcome: string; optionId?: string } };
      await update(ctx, sessionId, chunk(` permission=${res.outcome.outcome === "selected" ? res.outcome.optionId : "cancelled"}`));
    }
    if (prompt.includes("slow")) await sleep(3000, w.cancel.signal);
    for (const steer of w.steering) await update(ctx, sessionId, chunk(` steered=${steer}`));
    await update(ctx, sessionId, { sessionUpdate: "tool_call_update", toolCallId: "call-1", status: "completed" });
    if (w.cancel.signal.aborted) stopReason = "cancelled";
    s.history.push(prompt, ...w.steering);
    write(sessionId, s);
  } finally {
    working.delete(sessionId);
    await update(ctx, sessionId, { sessionUpdate: "state_update", state: "idle", stopReason });
  }
}

const app = agent({ name: "fake-agent" })
  .onRequest("initialize", () => ({
    protocolVersion: 2,
    info: { name: "fake-agent", version: "0.0.2" },
    capabilities: { session: { systemPrompt: process.env.FAKE_AGENT_APPEND_ONLY ? {} : { mode: { override: {} } } } },
  }) as never)
  .onRequest("session/new", ({ params }) => {
    const p = params as { cwd: string; systemPrompt?: never; _meta?: unknown; mcpServers?: unknown };
    const sessionId = randomUUID();
    write(sessionId, {
      cwd: p.cwd,
      model: "fake-small",
      history: [],
      resumes: 0,
      system: systemText(p.systemPrompt),
      meta: p._meta ?? null,
      mcp: p.mcpServers ?? null,
    });
    return { sessionId, configOptions: configOptions("fake-small") } as never;
  })
  .onRequest("session/resume", async ({ params, client }) => {
    const p = params as { sessionId: string; systemPrompt?: never; _meta?: unknown; mcpServers?: unknown };
    if (!existsSync(file(p.sessionId))) throw RequestError.invalidParams({ sessionId: p.sessionId }, "unknown session");
    const s = read(p.sessionId);
    s.resumes += 1;
    s.system = systemText(p.systemPrompt);
    s.meta = p._meta ?? null;
    s.mcp = p.mcpServers ?? null;
    write(p.sessionId, s);
    await update(client, p.sessionId, { sessionUpdate: "state_update", state: "idle" });
    return { configOptions: configOptions(s.model) } as never;
  })
  .onRequest("session/set_config_option", ({ params }) => {
    const p = params as { sessionId: string; value: string };
    const s = read(p.sessionId);
    s.model = String(p.value);
    write(p.sessionId, s);
    return { configOptions: configOptions(s.model) } as never;
  })
  .onNotification("session/cancel", ({ params }) => working.get((params as { sessionId: string }).sessionId)?.cancel.abort())
  .onRequest("*", ({ method }) => {
    if (method === "_fake/hang") return new Promise<never>(() => {});
    throw RequestError.methodNotFound(method);
  })
  .onRequest("session/prompt", ({ params, client }) => {
    const p = params as { sessionId: string; prompt: Block[]; idempotencyKey?: string };
    const known = p.idempotencyKey && keys.get(p.idempotencyKey);
    if (known) return { messageId: known } as never;
    const messageId = "u-" + randomUUID();
    if (p.idempotencyKey) keys.set(p.idempotencyKey, messageId);
    const prompt = textOf(p.prompt);
    const running = working.get(p.sessionId);
    if (running) {
      running.steering.push(prompt);
    } else {
      const w: Work = { cancel: new AbortController(), steering: [] };
      working.set(p.sessionId, w);
      setImmediate(() => void work(client, p.sessionId, prompt, w));
    }
    return { messageId } as never;
  });

const conn = app.connect(
  ndJsonStream(Writable.toWeb(process.stdout) as WritableStream<Uint8Array>, Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>),
);
process.stdin.once("end", () => process.exit(0));
await conn.closed;
process.exit(0);
