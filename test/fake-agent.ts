#!/usr/bin/env node
// A scripted ACP agent for tests. Prompt keywords: "permission", "slow", "crash".
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import {
  agent,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type AgentContext,
  type ContentBlock,
  type SessionConfigOption,
  type SessionUpdate,
} from "@agentclientprotocol/sdk";

type Stored = { cwd: string; model: string; history: { role: "user" | "agent"; text: string }[]; loads: number; system?: string | null; meta?: unknown };

const stateDir = process.env.FAKE_AGENT_STATE_DIR ?? path.join(process.cwd(), ".fake-agent");
mkdirSync(stateDir, { recursive: true });
const file = (id: string) => path.join(stateDir, `${id}.json`);
const read = (id: string): Stored => JSON.parse(readFileSync(file(id), "utf8")) as Stored;
const write = (id: string, s: Stored) => writeFileSync(file(id), JSON.stringify(s));
const cancels = new Map<string, AbortController>();

const configOptions = (model: string): SessionConfigOption[] => [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: model,
    options: [
      { value: "fake-small", name: "Fake small" },
      { value: "fake-large", name: "Fake large" },
    ],
  },
];

const systemText = (p: { mode: string; content: ContentBlock[] } | null | undefined) => (p ? `${p.mode}:${textOf(p.content)}` : null);
const textOf = (blocks: ContentBlock[]) => blocks.map((b) => (b.type === "text" ? b.text : "")).join("");
const update = (ctx: AgentContext, sessionId: string, u: SessionUpdate) => ctx.notify("session/update", { sessionId, update: u });
const chunk = (text: string): SessionUpdate => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
  });

const app = agent({ name: "fake-agent" })
  .onRequest("initialize", () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentCapabilities: { loadSession: true, sessionCapabilities: { systemPrompt: {} } },
    agentInfo: { name: "fake-agent", version: "0.0.1" },
  }))
  .onRequest("session/new", ({ params }) => {
    const sessionId = randomUUID();
    write(sessionId, { cwd: params.cwd, model: "fake-small", history: [], loads: 0, system: systemText(params.systemPrompt), meta: params._meta ?? null });
    return { sessionId, configOptions: configOptions("fake-small") };
  })
  .onRequest("session/load", async ({ params, client }) => {
    if (!existsSync(file(params.sessionId))) throw RequestError.invalidParams({ sessionId: params.sessionId }, "unknown session");
    const s = read(params.sessionId);
    s.loads += 1;
    s.system = systemText(params.systemPrompt);
    s.meta = params._meta ?? null;
    write(params.sessionId, s);
    for (const h of s.history) {
      await update(client, params.sessionId, {
        sessionUpdate: h.role === "user" ? "user_message_chunk" : "agent_message_chunk",
        content: { type: "text", text: h.text },
      });
    }
    return { configOptions: configOptions(s.model) };
  })
  .onRequest("session/set_config_option", ({ params }) => {
    const s = read(params.sessionId);
    s.model = String(params.value);
    write(params.sessionId, s);
    return { configOptions: configOptions(s.model) };
  })
  .onNotification("session/cancel", ({ params }) => cancels.get(params.sessionId)?.abort())
  .onRequest("session/prompt", async ({ params, client }) => {
    const { sessionId } = params;
    const s = read(sessionId);
    const prompt = textOf(params.prompt);
    if (prompt.includes("crash")) process.exit(3);
    const cancel = new AbortController();
    cancels.set(sessionId, cancel);
    try {
      s.history.push({ role: "user", text: prompt });
      await update(client, sessionId, chunk("Hello "));
      await update(client, sessionId, chunk(`from fake (model=${s.model} history=${s.history.length} loads=${s.loads})`));
      if (prompt.includes("system")) await update(client, sessionId, chunk(` system=${s.system ?? "none"}`));
      if (prompt.includes("meta")) await update(client, sessionId, chunk(` meta=${JSON.stringify(s.meta)}`));
      if (prompt.includes("gitconfig")) await update(client, sessionId, chunk(` gitconfig=${process.env.GIT_CONFIG_GLOBAL}`));
      if (prompt.includes("credential")) {
        const vars = ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY"].filter((v) => process.env[v] !== undefined);
        await update(client, sessionId, chunk(` env=${vars.map((v) => `${v}:${process.env[v]}`).join(",") || "none"}`));
      }
      await update(client, sessionId, { sessionUpdate: "tool_call", toolCallId: "call-1", title: "Read README", kind: "read", status: "pending" });
      if (prompt.includes("permission")) {
        const res = await client.request("session/request_permission", {
          sessionId,
          toolCall: { toolCallId: "call-1", title: "Read README" },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "reject", name: "Reject", kind: "reject_once" },
          ],
        });
        const outcome = res.outcome.outcome === "selected" ? res.outcome.optionId : "cancelled";
        await update(client, sessionId, chunk(`permission=${outcome}`));
      }
      if (prompt.includes("slow")) await sleep(3000, cancel.signal);
      await update(client, sessionId, { sessionUpdate: "tool_call_update", toolCallId: "call-1", status: "completed" });
      s.history.push({ role: "agent", text: "done" });
      write(sessionId, s);
      return { stopReason: cancel.signal.aborted ? "cancelled" : "end_turn" };
    } finally {
      cancels.delete(sessionId);
    }
  });

const conn = app.connect(
  ndJsonStream(Writable.toWeb(process.stdout) as WritableStream<Uint8Array>, Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>),
);
process.stdin.once("end", () => process.exit(0));
await conn.closed;
process.exit(0);
