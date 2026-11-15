#!/usr/bin/env node
// Drives one turn on a deployed runner, standing in for the core. Prints timings as JSON on stdout.
// Usage: npm run drive -- --url http://localhost:8001 --actor bree-dev/a1 --key core.key.pem [--harness claude-code] [--cwd /workspace] "prompt"
import { randomUUID, createPrivateKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { SignJWT } from "jose";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    url: { type: "string", default: "http://localhost:8001" },
    actor: { type: "string" },
    key: { type: "string" },
    harness: { type: "string", default: "claude-code" },
    cwd: { type: "string", default: "/workspace" },
    model: { type: "string" },
    allow: { type: "boolean", default: false },
    quiet: { type: "boolean", default: false },
  },
});
if (!values.actor || !values.key) throw new Error("--actor and --key are required");
const prompt = positionals[0] ?? "Say hello.";
const privateKey = createPrivateKey(readFileSync(values.key, "utf8"));

const token = async () => {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({}).setProtectedHeader({ alg: "EdDSA" }).setAudience(values.actor!)
    .setIssuedAt(now).setExpirationTime(now + 120).setJti(randomUUID()).sign(privateKey);
};

async function req(method: string, path: string, body?: unknown) {
  const res = await fetch(values.url + path, {
    method,
    headers: { authorization: `Bearer ${await token()}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function* events(after: number, wait: number): AsyncGenerator<any> {
  const res = await fetch(`${values.url}/v0/events?after=${after}&wait=${wait}`, { headers: { authorization: `Bearer ${await token()}` } });
  if (res.status !== 200 || !res.body) throw new Error(`events: ${res.status} ${await res.text()}`);
  const decoder = new TextDecoder();
  let buffered = "";
  for await (const chunk of res.body) {
    buffered += decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = buffered.indexOf("\n")) >= 0) {
      const line = buffered.slice(0, nl);
      buffered = buffered.slice(nl + 1);
      if (line) yield JSON.parse(line);
    }
  }
}

const t0 = performance.now();
const ms = () => Math.round(performance.now() - t0);
const timings: Record<string, number | string | null> = {};

const session = await req("PUT", "/v0/session", { harness: values.harness, model: values.model ?? null, cwd: values.cwd });
timings.session_ms = ms();
if (session.status !== 200) throw new Error(`PUT /v0/session: ${session.status} ${JSON.stringify(session.body)}`);

const turn = await req("POST", "/v0/turns", { turn_id: randomUUID(), principal: { id: "dev", display_name: "Dev" }, prompt: [{ type: "text", text: prompt }] });
timings.turn_accepted_ms = ms();
if (turn.status !== 202) throw new Error(`POST /v0/turns: ${turn.status} ${JSON.stringify(turn.body)}`);

let cursor = turn.body.started_seq - 1;
let text = "";
let outcome: any = null;
while (!outcome) {
  for await (const e of events(cursor, 30)) {
    cursor = e.seq;
    const u = e.acp?.update;
    if (e.type === "acp_update" && timings.first_update_ms === undefined) timings.first_update_ms = ms();
    if (u?.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") {
      if (timings.first_text_ms === undefined) timings.first_text_ms = ms();
      text += u.content.text;
      if (!values.quiet) process.stderr.write(u.content.text);
    } else if (u?.sessionUpdate === "tool_call" && !values.quiet) {
      process.stderr.write(`\n[tool] ${u.title}\n`);
    } else if (e.type === "permission_request") {
      const option = e.acp.options.find((o: any) => o.kind.startsWith(values.allow ? "allow" : "reject"));
      await req("POST", `/v0/permissions/${e.request_id}`, { option_id: option.optionId });
    }
    if (e.type === "turn_completed" || e.type === "turn_failed") { outcome = e; break; }
  }
}
timings.total_ms = ms();
console.log(JSON.stringify({ harness: values.harness, outcome: outcome.type, stop: outcome.stop_reason ?? outcome.error ?? null, timings, text }));
