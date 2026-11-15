#!/usr/bin/env node
// Runs one real turn through the runner. Needs the harness's API key in the environment.
// Usage: npm run smoke -- [claude-code|codex] ["prompt"] [--allow] [--model <id>]
import path from "node:path";
import { parseArgs } from "node:util";
import { client, keys, principal, startRunner, tempDir, text } from "../test/helpers.js";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { allow: { type: "boolean", default: false }, model: { type: "string" } },
});
const harness = positionals[0] ?? "claude-code";
const prompt = positionals[1] ?? "List the files in the current directory, then say hello.";

const defaults: Record<string, string> = {
  "claude-code": '["npx","-y","@agentclientprotocol/claude-agent-acp@0.107.0"]',
  codex: '["npx","-y","@agentclientprotocol/codex-acp@2.6.0"]',
};

const root = tempDir("bree-smoke");
const k = await keys();
const r = await startRunner(path.join(root, "state"), k, {
  BREE_HARNESS_CMD_CLAUDE_CODE: process.env.BREE_HARNESS_CMD_CLAUDE_CODE ?? defaults["claude-code"]!,
  BREE_HARNESS_CMD_CODEX: process.env.BREE_HARNESS_CMD_CODEX ?? defaults.codex!,
  // codex-acp signs in with CODEX_API_KEY or OPENAI_API_KEY only when told to.
  DEFAULT_AUTH_REQUEST: process.env.DEFAULT_AUTH_REQUEST ?? '{"methodId":"api-key"}',
});
const c = client(r, k);
console.error(`runner at ${r.base}, state in ${root}`);

try {
  const s = await c.req("PUT", "/v0/session", { harness, model: values.model ?? null, cwd: path.join(root, "work") });
  console.error("session:", JSON.stringify(s.body));
  if (s.status !== 200) throw new Error(`PUT /v0/session: ${s.status}`);

  const t = await c.req("POST", "/v0/turns", { turn_id: "smoke-1", principal, prompt: text(prompt) });
  if (t.status !== 202) throw new Error(`POST /v0/turns: ${t.status} ${JSON.stringify(t.body)}`);

  let cursor = t.body.started_seq - 1;
  for (let done = false; !done; ) {
    for (const e of await c.events(cursor, 5)) {
      cursor = e.seq;
      const u = e.acp?.update;
      if (u?.sessionUpdate === "agent_message_chunk" && u.content.type === "text") process.stdout.write(u.content.text);
      else if (u?.sessionUpdate === "tool_call") console.error(`\n[tool] ${u.title}`);
      else if (e.type === "permission_request") {
        const option = e.acp.options.find((o: any) => o.kind.startsWith(values.allow ? "allow" : "reject"));
        console.error(`\n[permission] ${e.acp.toolCall.title} -> ${option?.optionId}`);
        await c.req("POST", `/v0/permissions/${e.request_id}`, { option_id: option.optionId });
      } else if (e.type !== "acp_update") console.error(`\n[${e.type}] ${JSON.stringify({ ...e, acp: undefined })}`);
      if (e.type === "turn_completed" || e.type === "turn_failed") done = true;
    }
  }
} catch (err) {
  console.error(`${(err as Error).message}\n--- runner and harness stderr ---\n${r.stderr()}`);
  process.exitCode = 1;
} finally {
  await r.kill();
}
