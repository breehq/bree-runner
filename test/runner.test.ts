import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { generateKeyPair } from "jose";
import {
  agentText,
  client,
  isAgentRequest,
  isAnswer,
  isIdle,
  isRunEnd,
  keys,
  prompt,
  startRunner,
  tempDir,
  token,
  type Keys,
  type RunningRunner,
} from "./helpers.js";

let k: Keys;
const running: RunningRunner[] = [];

async function setup(env: Record<string, string> = {}, stateDir = path.join(tempDir("runner"), "state")) {
  const r = await startRunner(stateDir, k, env);
  running.push(r);
  return { r, c: client(r, k), stateDir, cwd: path.join(stateDir, "..", "work") };
}

before(async () => {
  k = await keys();
});

after(async () => {
  await Promise.all(running.map((r) => r.kill()));
});

describe("auth", () => {
  test("healthz is open; /v1 requires a valid, unused token for this actor", async () => {
    const { r } = await setup();
    const get = async (auth?: string) =>
      (await fetch(`${r.base}/v1/info`, { headers: auth ? { authorization: `Bearer ${auth}` } : {} })).status;

    assert.equal((await fetch(`${r.base}/healthz`)).status, 200);
    assert.equal(await get(), 401);
    assert.equal(await get(await token(k, { aud: "test-space/other" })), 401);
    assert.equal(await get(await token(k, { expIn: -60 })), 401);
    assert.equal(await get(await token(k, { expIn: 3600 })), 401, "lifetime over 5 minutes");
    const stranger = await generateKeyPair("EdDSA", { crv: "Ed25519" });
    assert.equal(await get(await token(k, { key: stranger.privateKey })), 401);

    const once = await token(k);
    assert.equal(await get(once), 200);
    assert.equal(await get(once), 401, "reused jti");
  });
});

describe("epoch fencing", () => {
  test("a lower epoch is refused, reads included; the highest survives a cold restart", async () => {
    const first = await setup();
    const call = async (r: RunningRunner, epoch: unknown, method = "GET", p = "/v1/info", body?: unknown) => {
      const res = await fetch(r.base + p, {
        method,
        headers: { authorization: `Bearer ${await token(k, { epoch })}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json().catch(() => null)) as any };
    };

    const fresh = await call(first.r, undefined);
    assert.equal(fresh.status, 200);
    assert.ok(fresh.body.features.includes("epoch"));
    assert.equal(fresh.body.epoch, null);

    assert.equal((await call(first.r, 5)).body.epoch, 5);
    assert.equal((await call(first.r, 7)).body.epoch, 7);
    assert.equal((await call(first.r, 7)).status, 200, "the same owner again");

    const stale = await call(first.r, 6);
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error, "stale_owner");
    assert.equal(stale.body.epoch, 7);
    assert.equal((await call(first.r, 6, "GET", "/v1/log?after=0")).status, 409, "reads are fenced too");
    const marker = path.join(first.stateDir, "..", "stale-exec");
    assert.equal((await call(first.r, 0, "POST", "/v1/exec", { command: `touch ${marker}` })).status, 409);
    assert.equal(existsSync(marker), false, "a stale owner's command never runs");

    assert.equal((await call(first.r, undefined)).status, 409, "once fenced, a token needs an epoch");
    for (const bad of [-1, 1.5, "8"]) assert.equal((await call(first.r, bad)).status, 401, `epoch ${JSON.stringify(bad)}`);
    assert.equal((await call(first.r, 7)).body.epoch, 7, "a refused token raises nothing");

    await first.r.kill();
    const second = await setup({}, first.stateDir);
    assert.equal((await call(second.r, 6)).status, 409);
    assert.equal((await call(second.r, 8)).body.epoch, 8);
  });
});

describe("bridge", () => {
  test("forwards a prompt, logs everything on the wire, and answers through the log", async () => {
    const { c, cwd } = await setup();
    const s = await c.req("PUT", "/v1/session", { harness: "claude-code", model: "fake-large", cwd });
    assert.equal(s.status, 200, JSON.stringify(s.body));
    assert.equal(s.body.harness_state, "ready");
    assert.equal(s.body.acp_protocol_version, 2);
    assert.ok(s.body.acp_session_id);
    assert.equal((await c.req("PUT", "/v1/session", { harness: "claude-code", model: "fake-large", cwd })).status, 200);
    assert.equal((await c.req("PUT", "/v1/session", { harness: "codex", cwd })).status, 409);

    const startSeq = s.body.last_seq;
    const sent = await prompt(c, "p1", "hi");
    assert.equal(sent.status, 202);
    assert.equal((await prompt(c, "p1", "hi")).body.duplicate, true, "a repeated id isn't sent twice");

    const { all } = await c.waitFor(isRunEnd, startSeq);
    assert.ok(all.every((e, i) => e.seq === startSeq + 1 + i), "dense, increasing seq");
    assert.equal(all[0].from, "client");
    assert.equal(all[0].message.method, "session/prompt");
    const answer = all.find(isAnswer("p1"));
    assert.equal(answer.from, "agent");
    assert.match(answer.message.result.messageId, /^u-/);
    assert.equal(agentText(all), "Hello from fake (model=fake-large history=0 resumes=0)");
  });

  test("a prompt mid-run steers the work; cancel stops it", async () => {
    const { c, cwd } = await setup();
    await c.req("PUT", "/v1/session", { harness: "claude-code", cwd });
    await prompt(c, "slow-1", "slow");
    await c.waitFor(isAnswer("slow-1"));
    await prompt(c, "steer-1", "go left");
    const { all } = await c.waitFor(isRunEnd);
    assert.match(agentText(all), /steered=go left$/);
    assert.equal(all.filter(isRunEnd).length, 1, "one run took both messages");

    const before = (await c.req("GET", "/v1/info")).body.last_seq;
    await prompt(c, "slow-2", "slow");
    await c.waitFor(isAnswer("slow-2"), before);
    const sessionId = (await c.req("GET", "/v1/info")).body.acp_session_id;
    const cancel = await c.req("POST", "/v1/acp", { jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
    assert.equal(cancel.status, 202);
    const { event } = await c.waitFor(isRunEnd, before);
    assert.equal(event.message.params.update.stopReason, "cancelled");
  });

  test("refuses what isn't the core's to send", async () => {
    const { c, cwd } = await setup();
    assert.equal((await prompt(c, "early", "hi")).status, 409, "no session yet");
    await c.req("PUT", "/v1/session", { harness: "claude-code", cwd });
    const send = (m: unknown) => c.req("POST", "/v1/acp", m);
    assert.equal((await send({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd } })).status, 403);
    assert.equal((await send({ jsonrpc: "2.0", id: "runner:9", method: "session/list", params: {} })).status, 400);
    assert.equal((await send({ id: 1, method: "session/list" })).status, 400, "not JSON-RPC 2.0");
    assert.equal((await send({ jsonrpc: "2.0", id: 77, result: {} })).status, 404, "no such request from the harness");
  });
});

describe("system prompt", () => {
  test("is appended on session/new and again on session/resume after a restart", async () => {
    const stateDir = path.join(tempDir("runner"), "state");
    const first = await setup({}, stateDir);
    const body = { harness: "claude-code", cwd: first.cwd, system_prompt: "You are the front agent." };
    assert.equal((await first.c.req("PUT", "/v1/session", body)).status, 200);
    assert.equal((await first.c.req("PUT", "/v1/session", { ...body, system_prompt: "other" })).status, 409);
    await prompt(first.c, "s1", "system?");
    const { all } = await first.c.waitFor(isRunEnd);
    assert.match(agentText(all), /system=append:You are the front agent\.$/);

    await first.r.kill();
    const second = await setup({}, stateDir);
    await fetch(`${second.r.base}/healthz`);
    const { event: started } = await second.c.waitFor((e) => e.type === "harness_started" && e.resumed);
    await prompt(second.c, "s2", "system again?");
    const again = await second.c.waitFor(isRunEnd, started.seq);
    assert.match(agentText(again.all), /resumes=1\) system=append:You are the front agent\.$/);
  });
});

describe("system prompt override", () => {
  const prompted = { harness: "claude-code", system_prompt: "You are the front agent." };

  test("replaces the harness's prompt on session/new and again on session/resume after a restart", async () => {
    const stateDir = path.join(tempDir("runner"), "state");
    const first = await setup({}, stateDir);
    assert.ok((await first.c.req("GET", "/v1/info")).body.features.includes("system_prompt_mode"));
    const body = { ...prompted, cwd: first.cwd, system_prompt_mode: "override" };
    assert.equal((await first.c.req("PUT", "/v1/session", body)).status, 200);
    assert.equal((await first.c.req("PUT", "/v1/session", body)).status, 200);
    assert.equal((await first.c.req("PUT", "/v1/session", { ...body, system_prompt_mode: "append" })).status, 409);
    await prompt(first.c, "o1", "system?");
    const { all } = await first.c.waitFor(isRunEnd);
    assert.match(agentText(all), /system=override:You are the front agent\.$/);

    await first.r.kill();
    const second = await setup({}, stateDir);
    await fetch(`${second.r.base}/healthz`);
    const { event: started } = await second.c.waitFor((e) => e.type === "harness_started" && e.resumed);
    await prompt(second.c, "o2", "system again?");
    const again = await second.c.waitFor(isRunEnd, started.seq);
    assert.match(agentText(again.all), /resumes=1\) system=override:You are the front agent\.$/);
  });

  test("refuses another mode, a missing prompt and codex", async () => {
    const { c, cwd } = await setup();
    const put = (body: Record<string, unknown>) => c.req("PUT", "/v1/session", { cwd, ...body });
    for (const system_prompt_mode of ["replace", "", true, 1]) {
      assert.equal((await put({ ...prompted, system_prompt_mode })).body.error, "bad_request", String(system_prompt_mode));
    }
    for (const system_prompt of [undefined, null, ""]) {
      const refused = await put({ harness: "claude-code", system_prompt, system_prompt_mode: "override" });
      assert.deepEqual([refused.status, refused.body.error], [400, "bad_request"], String(system_prompt));
    }
    const codex = await put({ ...prompted, harness: "codex", system_prompt_mode: "override" });
    assert.deepEqual([codex.status, codex.body.error], [400, "unsupported"]);
    assert.equal((await c.req("GET", "/v1/info")).body.session_state, "unconfigured");
  });

  test("fails loudly, never appending, when the adapter doesn't advertise override", async () => {
    const { c, cwd } = await setup({ FAKE_AGENT_APPEND_ONLY: "1" });
    const res = await c.req("PUT", "/v1/session", { ...prompted, cwd, system_prompt_mode: "override" });
    assert.deepEqual([res.status, res.body.error], [502, "harness_failed"]);
    assert.match(res.body.message, /overriding its system prompt/);
    const sent = (await c.events(0)).filter((e) => e.type === "acp" && e.from === "runner").map((e) => e.message.method);
    assert.deepEqual(sent, ["initialize"]);
  });

  test("a session stored without a mode is an append session", async () => {
    const stateDir = path.join(tempDir("runner"), "state");
    const first = await setup({}, stateDir);
    const body = { ...prompted, cwd: first.cwd };
    assert.equal((await first.c.req("PUT", "/v1/session", body)).status, 200);
    await first.r.kill();
    const sessionFile = path.join(stateDir, "session.json");
    const { system_prompt_mode: _, ...stored } = JSON.parse(readFileSync(sessionFile, "utf8"));
    writeFileSync(sessionFile, JSON.stringify(stored));

    const second = await setup({}, stateDir);
    assert.equal((await second.c.req("PUT", "/v1/session", body)).status, 200);
    assert.equal((await second.c.req("PUT", "/v1/session", { ...body, system_prompt_mode: "append" })).status, 200);
    assert.equal((await second.c.req("PUT", "/v1/session", { ...body, system_prompt_mode: "override" })).status, 409);
    await prompt(second.c, "old", "system?");
    const { all } = await second.c.waitFor(isRunEnd);
    assert.match(agentText(all), /system=append:You are the front agent\.$/);
  });
});

describe("builtin tools", () => {
  test("off for claude-code passes the tools option on new and resume; codex refuses", async () => {
    const stateDir = path.join(tempDir("runner"), "state");
    const first = await setup({}, stateDir);
    assert.equal((await first.c.req("PUT", "/v1/session", { harness: "codex", cwd: first.cwd, builtin_tools: false })).status, 400);
    assert.equal((await first.c.req("PUT", "/v1/session", { harness: "claude-code", cwd: first.cwd, builtin_tools: false })).status, 200);
    await prompt(first.c, "m1", "meta?");
    const { all } = await first.c.waitFor(isRunEnd);
    assert.match(agentText(all), /meta=\{"claudeCode":\{"options":\{"tools":\["ToolSearch"\]\}\}\}$/);

    await first.r.kill();
    const second = await setup({}, stateDir);
    await prompt(second.c, "m2", "meta again?");
    const { event: started } = await second.c.waitFor((e) => e.type === "harness_started" && e.resumed);
    const again = await second.c.waitFor(isRunEnd, started.seq);
    assert.match(agentText(again.all), /meta=\{"claudeCode":\{"options":\{"tools":\["ToolSearch"\]\}\}\}$/);
  });
});

describe("MCP tool timeout", () => {
  const bree = { type: "http", name: "bree", url: "http://core.test/mcp", headers: [{ name: "Authorization", value: "Bearer placeholder" }] };
  const local = { type: "stdio", name: "local", command: "/bin/true" };
  const mcpOf = (all: unknown[]) => JSON.parse(agentText(all as never).match(/ mcp=(.*)$/)![1]!);

  test("claude-code gets the timeout in its environment, in milliseconds, with the servers unchanged", async () => {
    const stateDir = path.join(tempDir("runner"), "state");
    const first = await setup({ MCP_TOOL_TIMEOUT: "5" }, stateDir);
    const body = { harness: "claude-code", cwd: first.cwd, mcp_servers: [bree], mcp_tool_timeout_s: 4200 };
    assert.equal((await first.c.req("PUT", "/v1/session", { ...body, mcp_tool_timeout_s: 0 })).status, 400);
    assert.equal((await first.c.req("PUT", "/v1/session", { ...body, mcp_tool_timeout_s: "4200" })).status, 400);
    assert.equal((await first.c.req("PUT", "/v1/session", body)).status, 200);
    assert.equal((await first.c.req("PUT", "/v1/session", { ...body, mcp_tool_timeout_s: 60 })).status, 409);
    await prompt(first.c, "t1", "mcp?");
    const { all } = await first.c.waitFor(isRunEnd);
    assert.deepEqual(mcpOf(all), {
      servers: [bree],
      env: { MCP_TOOL_TIMEOUT: "4200000", CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: "4200000" },
    });

    await first.r.kill();
    const second = await setup({}, stateDir);
    await fetch(`${second.r.base}/healthz`);
    const { event: started } = await second.c.waitFor((e) => e.type === "harness_started" && e.resumed);
    await prompt(second.c, "t2", "mcp again?");
    const again = await second.c.waitFor(isRunEnd, started.seq);
    assert.deepEqual(mcpOf(again.all).env, { MCP_TOOL_TIMEOUT: "4200000", CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: "4200000" });
  });

  test("codex gets its HTTP servers in its config with tool_timeout_sec, and the rest over ACP", async () => {
    const { c, cwd } = await setup({ CODEX_CONFIG: JSON.stringify({ model_provider: "bree" }) });
    const body = { harness: "codex", cwd, mcp_servers: [bree, local], mcp_tool_timeout_s: 4200 };
    const put = await c.req("PUT", "/v1/session", body);
    assert.equal(put.status, 200, JSON.stringify(put.body));
    await prompt(c, "t3", "mcp?");
    const { all } = await c.waitFor(isRunEnd);
    const mcp = mcpOf(all);
    assert.deepEqual(mcp.servers, [local]);
    assert.deepEqual(JSON.parse(mcp.env.CODEX_CONFIG), {
      model_provider: "bree",
      mcp_servers: {
        bree: { url: "http://core.test/mcp", http_headers: { Authorization: "Bearer placeholder" }, tool_timeout_sec: 4200 },
      },
    });
    assert.equal(mcp.env.MCP_TOOL_TIMEOUT, undefined);
  });

  test("without a timeout, every harness keeps its own and gets the servers over ACP", async () => {
    const { c, cwd } = await setup({ MCP_TOOL_TIMEOUT: "", CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: "", CODEX_CONFIG: "" });
    assert.equal((await c.req("PUT", "/v1/session", { harness: "codex", cwd, mcp_servers: [bree] })).status, 200);
    await prompt(c, "t4", "mcp?");
    const { all } = await c.waitFor(isRunEnd);
    assert.deepEqual(mcpOf(all), { servers: [bree], env: {} });
  });
});

describe("model credential", () => {
  test("the harness gets only the session's credential variable, as a placeholder", async () => {
    const { c, cwd } = await setup({ ANTHROPIC_API_KEY: "sk-real-leaked", OPENAI_API_KEY: "sk-other" });
    assert.equal((await c.req("PUT", "/v1/session", { harness: "claude-code", cwd, model_credential: "openai_api_key" })).status, 400);
    assert.equal((await c.req("PUT", "/v1/session", { harness: "claude-code", cwd, model_credential: "anthropic_oauth_token" })).status, 200);
    await prompt(c, "k1", "credential?");
    const { all } = await c.waitFor(isRunEnd);
    assert.match(agentText(all), /env=CLAUDE_CODE_OAUTH_TOKEN:placeholder$/);
  });
});

describe("git identity", () => {
  test("commits are by the identity the core sets, and git never guesses one", async () => {
    const { c, cwd, stateDir } = await setup();
    assert.equal((await c.req("PUT", "/v1/session", { harness: "claude-code", cwd })).status, 200);
    const gitconfig = path.join(stateDir, "gitconfig");
    const read = (key: string) => {
      const r = spawnSync("git", ["config", "--global", key], { env: { ...process.env, GIT_CONFIG_GLOBAL: gitconfig } });
      return r.status === 0 ? r.stdout.toString().trim() : null;
    };
    assert.equal(read("user.email"), null);
    assert.equal(read("user.useConfigOnly"), "true");

    const ada = { name: 'Ada "the" Lovelace', email: "1+ada@users.noreply.github.com" };
    assert.equal((await c.req("PUT", "/v1/git", ada)).status, 200);
    await prompt(c, "g1", "gitconfig?");
    const { all } = await c.waitFor(isRunEnd);
    assert.match(agentText(all), new RegExp(`gitconfig=${gitconfig}$`));
    assert.equal(read("user.name"), ada.name);
    assert.equal(read("user.email"), ada.email);

    assert.equal((await c.req("PUT", "/v1/git", null)).status, 200);
    assert.equal(read("user.email"), null);
    assert.equal(read("user.useConfigOnly"), "true");
    assert.equal((await c.req("PUT", "/v1/git", { name: "x\n[core]", email: "e" })).status, 400);
  });
});

describe("workload", () => {
  test("services start and stay up; exec runs commands; both need a token", async () => {
    const { r, c, stateDir } = await setup();
    const marker = path.join(stateDir, "..", "ready-marker");
    assert.equal((await fetch(`${r.base}/v1/exec`, { method: "POST", body: "{}" })).status, 401);

    const started = await c.req("POST", "/v1/services", {
      services: { db: { run: `sleep 0.3 && touch ${marker} && sleep 600`, ready: `test -f ${marker}` } },
    });
    assert.equal(started.status, 200);
    assert.deepEqual(started.body.services.db, { ready: true, exited: null });

    const again = await c.req("POST", "/v1/services", { services: { db: { run: "exit 1", ready: "true" } } });
    assert.deepEqual(again.body.services.db, { ready: true, exited: null }, "a running service isn't restarted");

    const dies = await c.req("POST", "/v1/services", { services: { broken: { run: "exit 3", ready: "false" } } });
    assert.equal(dies.status, 502);
    assert.equal(dies.body.error, "service_exited");

    const ok = await c.req("POST", "/v1/exec", { command: "echo seeded $ROWS && exit 0", env: { ROWS: "42" } });
    assert.equal(ok.body.exit_code, 0);
    assert.match(ok.body.output, /seeded 42/);
    const bad = await c.req("POST", "/v1/exec", { command: "echo nope >&2; exit 7" });
    assert.equal(bad.body.exit_code, 7);
    assert.match(bad.body.output, /nope/);
  });
});

describe("keyed exec", () => {
  test("an id runs the command once; a repeat waits for it or returns its outcome, also from the log", async () => {
    const { c, stateDir } = await setup();
    const runs = path.join(stateDir, "..", "runs");
    const body = { id: "warm-1", command: `echo run >> ${runs}; sleep 0.5; echo done`, timeout_s: 30 };

    const [a, b] = await Promise.all([c.req("POST", "/v1/exec", body), c.req("POST", "/v1/exec", body)]);
    assert.equal(a.status, 200, JSON.stringify(a.body));
    assert.deepEqual(a.body, b.body, "the repeat waited for the same execution");
    assert.equal(a.body.id, "warm-1");
    assert.equal(a.body.exit_code, 0);
    assert.match(a.body.output, /done/);
    assert.deepEqual((await c.req("POST", "/v1/exec", body)).body, a.body, "a repeat after it ended");
    assert.equal(readFileSync(runs, "utf8"), "run\n", "one run");

    const status = await c.req("GET", "/v1/exec/warm-1");
    assert.deepEqual(status.body, { id: "warm-1", state: "finished", result: { exit_code: 0, output: a.body.output, seconds: a.body.seconds, timed_out: false } });
    const events = await c.events(0);
    const started = events.filter((e) => e.type === "exec_started");
    const finished = events.filter((e) => e.type === "exec_finished");
    assert.deepEqual(started.map((e) => e.id), ["warm-1"]);
    assert.deepEqual(finished.map((e) => [e.id, e.result.exit_code]), [["warm-1", 0]]);
    assert.ok(started[0].seq < finished[0].seq);

    const conflict = await c.req("POST", "/v1/exec", { ...body, command: "true" });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error, "exec_conflict");
    assert.equal((await c.req("GET", "/v1/exec/nope")).status, 404);
    assert.equal((await c.req("POST", "/v1/exec", { id: "", command: "true" })).status, 400);
    assert.ok((await c.req("GET", "/v1/info")).body.features.includes("exec_id"));
  });

  test("a caller whose connection broke re-attaches by id", async () => {
    const { r, c, stateDir } = await setup();
    const runs = path.join(stateDir, "..", "runs");
    const body = { id: "checkout", command: `echo run >> ${runs}; sleep 1; echo cloned`, timeout_s: 30 };
    const gone = new AbortController();
    const first = fetch(`${r.base}/v1/exec`, {
      method: "POST",
      headers: { authorization: `Bearer ${await token(k)}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: gone.signal,
    }).catch(() => null);
    await c.waitFor((e) => e.type === "exec_started");
    gone.abort();
    await first;
    assert.equal((await c.req("GET", "/v1/exec/checkout")).body.state, "running");

    const again = await c.req("POST", "/v1/exec", body);
    assert.equal(again.body.exit_code, 0);
    assert.match(again.body.output, /cloned/);
    assert.equal(readFileSync(runs, "utf8"), "run\n", "one run");
  });

  test("an exec a cold restart cut off is finished as interrupted, and never runs again", async () => {
    const first = await setup();
    const runs = path.join(first.stateDir, "..", "runs");
    const body = { id: "long", command: `echo run >> ${runs}; sleep 2`, timeout_s: 30 };
    void first.c.req("POST", "/v1/exec", body).catch(() => null);
    await first.c.waitFor((e) => e.type === "exec_started");
    await first.r.kill();

    const second = await setup({}, first.stateDir);
    const status = await second.c.req("GET", "/v1/exec/long");
    assert.equal(status.body.state, "finished");
    assert.equal(status.body.result.interrupted, true);
    assert.equal(status.body.result.exit_code, null);
    const again = await second.c.req("POST", "/v1/exec", body);
    assert.equal(again.body.interrupted, true);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(readFileSync(runs, "utf8"), "run\n", "not run again");
    const finished = (await second.c.events(0)).filter((e) => e.type === "exec_finished");
    assert.deepEqual(finished.map((e) => [e.id, e.result.interrupted]), [["long", true]]);
  });
});

describe("proxy", () => {
  const freePort = () =>
    new Promise<number>((resolve) => {
      const srv = createServer();
      srv.listen(0, "127.0.0.1", () => {
        const port = (srv.address() as AddressInfo).port;
        srv.close(() => resolve(port));
      });
    });

  // An HTTP service that echoes what reached it, writes its pid and counts its starts.
  const echo = (port: number, dir: string) => {
    const file = path.join(dir, "echo.cjs");
    writeFileSync(
      file,
      `const fs = require("fs");
fs.writeFileSync(${JSON.stringify(path.join(dir, "pid"))}, String(process.pid));
fs.appendFileSync(${JSON.stringify(path.join(dir, "starts"))}, "start\\n");
require("http").createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    if (req.url.startsWith("/slow")) return setTimeout(() => res.end("late"), 2000);
    res.writeHead(201, { "content-type": "application/json", "bree-echo": "yes", "x-private": "no" });
    res.end(JSON.stringify({ method: req.method, url: req.url, body, headers: req.headers }));
  });
}).listen(${port}, "127.0.0.1");
`,
    );
    return `${JSON.stringify(process.execPath)} ${JSON.stringify(file)}`;
  };

  const raw = async (r: RunningRunner, method: string, p: string, body?: string, headers: Record<string, string> = {}) => {
    const res = await fetch(r.base + p, { method, headers: { authorization: `Bearer ${await token(k)}`, ...headers }, body });
    return { status: res.status, headers: res.headers, text: await res.text() };
  };

  test("forwards one request to a service's port, waits for it after a cold restart, and refuses others", async () => {
    const first = await setup();
    const dir = path.join(first.stateDir, "..");
    const port = await freePort();
    const started = await first.c.req("POST", "/v1/services", { services: { worker: { run: echo(port, dir), port } } });
    assert.equal(started.status, 200, JSON.stringify(started.body));

    assert.equal((await fetch(`${first.r.base}/v1/proxy/${port}/x`, { method: "POST" })).status, 401, "needs a token");

    const res = await raw(first.r, "POST", `/v1/proxy/${port}/a/handle?x=1`, '{"hi":1}', {
      "content-type": "application/json",
      "bree-delivery": "d1",
      cookie: "secret",
    });
    assert.equal(res.status, 201);
    assert.equal(res.headers.get("bree-echo"), "yes");
    assert.equal(res.headers.get("x-private"), null, "only content-type and bree- headers come back");
    assert.equal(res.headers.get("bree-proxied"), "worker");
    const seen = JSON.parse(res.text);
    assert.equal(seen.method, "POST");
    assert.equal(seen.url, "/a/handle?x=1");
    assert.equal(seen.body, '{"hi":1}');
    assert.equal(seen.headers["bree-delivery"], "d1");
    assert.equal(seen.headers.cookie, undefined, "only content-type, accept and bree- headers go through");
    assert.equal(seen.headers.authorization, undefined, "the core's token stays with the runner");

    const unknown = await raw(first.r, "GET", `/v1/proxy/${port === 65535 ? 65534 : port + 1}/`);
    assert.equal(unknown.status, 404);
    assert.equal(JSON.parse(unknown.text).error, "service_not_found");

    const slow = await raw(first.r, "GET", `/v1/proxy/${port}/slow`, undefined, { "bree-proxy-timeout-ms": "300" });
    assert.equal(slow.status, 504);
    assert.equal(JSON.parse(slow.text).error, "upstream_timeout");
    assert.equal((await raw(first.r, "GET", `/v1/proxy/${port}/`, undefined, { "bree-proxy-timeout-ms": "0" })).status, 400);
    assert.ok((await first.c.req("GET", "/v1/info")).body.features.includes("proxy"));

    // A cold boot keeps files, not processes.
    await first.r.kill();
    process.kill(Number(readFileSync(path.join(dir, "pid"), "utf8")), "SIGKILL");
    await new Promise((resolve) => setTimeout(resolve, 200));

    const second = await setup({}, first.stateDir);
    const again = await raw(second.r, "GET", `/v1/proxy/${port}/again`);
    assert.equal(again.status, 201, again.text);
    assert.equal(JSON.parse(again.text).url, "/again");
    assert.equal(readFileSync(path.join(dir, "starts"), "utf8"), "start\nstart\n", "started again once");
    assert.deepEqual((await second.c.req("GET", "/v1/services")).body.services.worker, { ready: true, exited: null });
    process.kill(Number(readFileSync(path.join(dir, "pid"), "utf8")), "SIGKILL");
  });
});

describe("image services", () => {
  test("the runner doesn't start them; it waits until their port accepts connections", async () => {
    const { c } = await setup();
    const listener = createServer((sock) => sock.end());
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    const port = (listener.address() as AddressInfo).port;
    listener.close();

    const waiting = c.req("POST", "/v1/services", { services: { pg: { port } } });
    await new Promise((r) => setTimeout(r, 700));
    const server = createServer((sock) => sock.end());
    await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
    try {
      const res = await waiting;
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual(res.body.services.pg, { ready: true, exited: null });
      assert.equal((await c.req("POST", "/v1/services", { services: { pg: {} } })).status, 400, "needs ready or port");
    } finally {
      server.close();
    }
  });
});

describe("the harness's requests", () => {
  test("the core answers with a JSON-RPC response", async () => {
    const { c, cwd } = await setup();
    await c.req("PUT", "/v1/session", { harness: "claude-code", cwd });
    await prompt(c, "p1", "permission please");
    const { event: req } = await c.waitFor(isAgentRequest("session/request_permission"));
    assert.deepEqual(req.message.params.options.map((o: any) => o.optionId), ["allow", "reject"]);

    const answer = { jsonrpc: "2.0", id: req.message.id, result: { outcome: { outcome: "selected", optionId: "allow" } } };
    assert.equal((await c.req("POST", "/v1/acp", answer)).status, 202);
    assert.equal((await c.req("POST", "/v1/acp", answer)).status, 409);

    const { all } = await c.waitFor(isRunEnd, req.seq);
    assert.match(agentText(all), /permission=allow/);
  });

  test("an unanswered request gets an error, which fails closed", async () => {
    const { c, cwd } = await setup({ BREE_REQUEST_TIMEOUT_MS: "300" });
    await c.req("PUT", "/v1/session", { harness: "claude-code", cwd });
    await prompt(c, "p2", "permission please");
    const { event: req } = await c.waitFor(isAgentRequest("session/request_permission"));
    const { all } = await c.waitFor(isRunEnd, req.seq);
    const answer = all.find(isAnswer(req.message.id));
    assert.equal(answer.from, "runner");
    assert.match(answer.message.error.message, /didn't answer in time/);
  });
});

describe("eviction", () => {
  test("SIGTERM is logged for the core and the runner keeps serving", async () => {
    const { r, c } = await setup();
    assert.ok((await c.req("GET", "/v1/info")).body.features.includes("signal_event"));
    r.proc.kill("SIGTERM");
    const { event } = await c.waitFor((e) => e.type === "signal");
    assert.equal(event.signal, "SIGTERM");
    assert.equal((await c.req("GET", "/v1/info")).status, 200);
  });
});

describe("restarts", () => {
  test("cold restart resumes the ACP session and continues the log", async () => {
    const first = await setup();
    const { c, cwd, stateDir } = first;
    await c.req("PUT", "/v1/session", { harness: "claude-code", model: "fake-large", cwd });
    await prompt(c, "a", "one");
    await c.waitFor(isRunEnd);
    const before = (await c.req("GET", "/v1/info")).body;

    first.r.proc.kill("SIGTERM");
    assert.equal((await fetch(`${first.r.base}/healthz`)).status, 200, "SIGTERM is ignored");
    await first.r.kill("SIGKILL");

    const second = await setup({}, stateDir);
    const c2 = second.c;
    const wake = (await (await fetch(`${second.r.base}/healthz`)).json()) as any;
    assert.equal(wake.wake_count, 2);
    const { event: started, all } = await c2.waitFor((e) => e.type === "harness_started", before.last_seq);
    assert.equal(all[0].seq, before.last_seq + 1, "seq continues across the restart");
    assert.equal(started.resumed, true);
    assert.equal(started.acp_session_id, before.acp_session_id);
    assert.ok(all.some(isIdle), "resume reports the session's state");

    assert.equal((await prompt(c2, "a", "one")).body.duplicate, true, "ids are remembered across restarts");
    await prompt(c2, "b", "two");
    const done = await c2.waitFor(isRunEnd, started.seq);
    assert.equal(agentText(done.all), "Hello from fake (model=fake-large history=1 resumes=1)");

    const onDisk = readFileSync(path.join(stateDir, "events.ndjson"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(onDisk.map((e) => e.seq), onDisk.map((_, i) => i + 1));
  });

  test("a request unanswered at a cold restart gets an error", async () => {
    const first = await setup();
    await first.c.req("PUT", "/v1/session", { harness: "claude-code", cwd: first.cwd });
    const sessionId = (await first.c.req("GET", "/v1/info")).body.acp_session_id;
    await first.c.req("POST", "/v1/acp", { jsonrpc: "2.0", id: "list-1", method: "_fake/hang", params: { sessionId } });
    await first.c.waitFor((e) => e.type === "acp" && e.message.id === "list-1");
    await first.r.kill("SIGKILL");

    const second = await setup({}, first.stateDir);
    const { event } = await second.c.waitFor(isAnswer("list-1"));
    assert.equal(event.from, "runner");
    assert.match(event.message.error.message, /runner restarted/);
  });

  test("a harness crash answers what's pending and the next wake restarts it", async () => {
    const { r, c, cwd } = await setup();
    await c.req("PUT", "/v1/session", { harness: "codex", cwd });
    await prompt(c, "boom", "crash");
    const { event } = await c.waitFor((e) => e.type === "harness_exited");
    await fetch(`${r.base}/healthz`);
    await c.waitFor((e) => e.type === "harness_started" && e.resumed, event.seq);
    await prompt(c, "after", "hi");
    const done = await c.waitFor(isRunEnd, event.seq);
    assert.match(agentText(done.all), /resumes=1/);
  });
});

async function raw(r: RunningRunner, method: string, p: string, body?: Buffer | string, type = "application/json") {
  const res = await fetch(r.base + p, {
    method,
    headers: { authorization: `Bearer ${await token(k)}`, ...(body === undefined ? {} : { "content-type": type }) },
    body,
  });
  return { status: res.status, body: Buffer.from(await res.arrayBuffer()), headers: res.headers };
}

describe("moving between sandboxes", () => {
  test("a session exported from one sandbox resumes in another", async () => {
    const root = tempDir("move");
    const cwd = path.join(root, "work");
    const sandbox = (name: string) => {
      const home = path.join(root, name, "home");
      return setup(
        { HOME: home, BREE_WORKSPACE_DIR: cwd, FAKE_AGENT_STATE_DIR: path.join(home, ".claude", "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-")) },
        path.join(root, name, "state"),
      );
    };
    const a = await sandbox("a");
    const s = await a.c.req("PUT", "/v1/session", { harness: "claude-code", cwd });
    await prompt(a.c, "p1", "remember this");
    await a.c.waitFor(isRunEnd, s.body.last_seq);

    const exported = await raw(a.r, "GET", "/v1/session/archive");
    assert.equal(exported.status, 200);

    const b = await sandbox("b");
    const q = `?harness=claude-code&cwd=${encodeURIComponent(cwd)}`;
    const imported = await raw(b.r, "PUT", "/v1/session/archive" + q, exported.body, "application/gzip");
    assert.equal(imported.status, 200, imported.body.toString());
    assert.ok(JSON.parse(imported.body.toString()).files >= 1);

    const resumed = await b.c.req("PUT", "/v1/session", { harness: "claude-code", cwd, acp_session_id: s.body.acp_session_id });
    assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
    assert.equal(resumed.body.acp_session_id, s.body.acp_session_id);
    const started = await b.c.waitFor((e) => e.type === "harness_started");
    assert.equal(started.event.resumed, true);
    await prompt(b.c, "p2", "what did I say?");
    const { all } = await b.c.waitFor(isRunEnd, started.event.seq);
    assert.match(agentText(all), /history=1 resumes=1/);

    assert.equal((await raw(b.r, "PUT", "/v1/session/archive" + q, exported.body, "application/gzip")).status, 409, "only before the session is configured");
  });

  test("an import writes only the harness's session files", async () => {
    const root = tempDir("move");
    const a = await setup({ HOME: path.join(root, "a"), BREE_WORKSPACE_DIR: path.join(root, "a") }, path.join(root, "sa"));
    const b = await setup({ HOME: path.join(root, "b") }, path.join(root, "sb"));
    spawnSync("sh", ["-c", `mkdir -p "${root}/a/.ssh" && echo key > "${root}/a/.ssh/authorized_keys"`]);
    const archive = await raw(a.r, "POST", "/v1/files/archive", JSON.stringify({ paths: [".ssh"] }));
    const res = await raw(b.r, "PUT", "/v1/session/archive?harness=claude-code&cwd=/workspace", archive.body, "application/gzip");
    assert.equal(res.status, 400);
    assert.match(res.body.toString(), /may not be written/);
  });

  test("only the repository's own work moves; the new sandbox fetches the rest from origin", async () => {
    const root = tempDir("delta");
    const origin = path.join(root, "origin.git");
    const from = path.join(root, "from");
    const to = path.join(root, "to");
    const sh = (cwd: string, script: string) => {
      const r = spawnSync("sh", ["-ec", script], { cwd, encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout;
    };
    sh(root, `git init -q --bare -b main origin.git && git init -q -b main seed && mkdir -p to/warm && echo built > to/warm/out && echo stale > to/a.txt
      cd seed && git config user.email t@t && git config user.name t
      for i in 1 2 3; do echo $i > a.txt && git add a.txt && git commit -qm "pushed $i"; done
      echo big > big.bin && git add big.bin && git commit -qm "pushed big" && git push -q ../origin.git main`);
    sh(root, `git init -q -b main from && cd from && git remote add origin ../origin.git && git fetch -q --depth=50 origin main
      git checkout -q -f -B main origin/main && git branch -q --set-upstream-to=origin/main
      git config user.email t@t && git config user.name t
      echo local > l.txt && git add l.txt && git commit -qm "unpushed"
      git checkout -q -b side && echo side > side.txt && git add side.txt && git commit -qm "side" && git checkout -q main
      echo staged > s.txt && git add s.txt && echo changed > a.txt && git rm -q big.bin && echo scratch > notes.md`);
    const before = sh(from, "git status --porcelain=v1 -b");

    const a = await setup({ BREE_WORKSPACE_DIR: from }, path.join(root, "sa"));
    const b = await setup({ BREE_WORKSPACE_DIR: to }, path.join(root, "sb"));
    const archive = await raw(a.r, "POST", "/v1/files/archive", JSON.stringify({ repository: "local", paths: ["notes.md"] }));
    assert.equal(archive.status, 200);
    assert.equal(archive.headers.get("bree-repository"), "local");
    const listed = sh(root, `printf '%s' '${archive.body.toString("base64")}' | base64 -d | tar -tzf -`);
    assert.doesNotMatch(listed, /objects|a\.txt|big\.bin/);
    assert.equal(sh(from, "test -e .git/bree-move || echo gone"), "gone\n");

    const put = await raw(b.r, "PUT", "/v1/files", archive.body, "application/gzip");
    assert.equal(put.status, 200, put.body.toString());
    assert.ok(JSON.parse(put.body.toString()).repository.wants >= 1);

    assert.equal(sh(to, "git status --porcelain=v1 -b"), before + "?? warm/\n");
    assert.equal(sh(to, "git log --format=%s main"), "unpushed\npushed big\npushed 3\npushed 2\npushed 1\n");
    assert.equal(sh(to, "git log -1 --format=%s side"), "side\n");
    assert.equal(sh(to, "cat a.txt s.txt notes.md warm/out"), "changed\nstaged\nscratch\nbuilt\n");
    assert.equal(sh(to, "git diff --cached --name-only"), "big.bin\ns.txt\n");
    assert.equal(sh(to, "test -e .git/bree-move || echo gone"), "gone\n");
    assert.equal(sh(to, "git for-each-ref refs/bree-move"), "");
  });

  test("a repository origin can't complete moves whole", async () => {
    const root = tempDir("delta");
    const sh = (cwd: string, script: string) => {
      const r = spawnSync("sh", ["-ec", script], { cwd, encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout;
    };
    sh(root, `mkdir to && git init -q -b main from && cd from && git config user.email t@t && git config user.name t
      echo one > a.txt && git add a.txt && git commit -qm only`);
    const a = await setup({ BREE_WORKSPACE_DIR: path.join(root, "from") }, path.join(root, "sa"));
    const b = await setup({ BREE_WORKSPACE_DIR: path.join(root, "to") }, path.join(root, "sb"));
    const archive = await raw(a.r, "POST", "/v1/files/archive", JSON.stringify({ repository: "local" }));
    assert.equal(archive.headers.get("bree-repository"), "whole");
    assert.equal((await raw(b.r, "PUT", "/v1/files", archive.body, "application/gzip")).status, 200);
    assert.equal(sh(path.join(root, "to"), "git log --format=%s && cat a.txt"), "only\none\n");

    sh(root, `rm -rf from/.git/bree-move to && mkdir to && cd from && git remote add origin ../nowhere.git && git update-ref refs/remotes/origin/main HEAD
      echo two > a.txt`);
    const local = await raw(a.r, "POST", "/v1/files/archive", JSON.stringify({ repository: "local" }));
    assert.equal(local.headers.get("bree-repository"), "local");
    const failed = await raw(b.r, "PUT", "/v1/files", local.body, "application/gzip");
    assert.equal(failed.status, 409);
    assert.match(failed.body.toString(), /repository_not_restored/);
    assert.equal(sh(path.join(root, "to"), "test -e .git || echo none"), "none\n");
  });

  test("the workspace's repository, tracked files and chosen paths move; nothing else", async () => {
    const root = tempDir("files");
    const from = path.join(root, "from");
    const to = path.join(root, "to");
    const sh = (cwd: string, script: string) => {
      const r = spawnSync("sh", ["-ec", script], { cwd, encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout;
    };
    sh(root, "mkdir -p from to");
    sh(from, `git init -q && git config user.email t@t && git config user.name t
      echo one > a.txt && mkdir -p lib && echo lib > lib/x.rb && ln -s a.txt link
      git add . && git commit -qm first
      echo two > a.txt && echo staged > s.txt && git add s.txt
      echo scratch > notes.md && mkdir -p tmp && echo f > tmp/fixture && echo junk > junk.txt
      git commit -qm second --allow-empty`);
    const a = await setup({ BREE_WORKSPACE_DIR: from }, path.join(root, "sa"));
    const b = await setup({ BREE_WORKSPACE_DIR: to }, path.join(root, "sb"));
    const archive = await raw(a.r, "POST", "/v1/files/archive", JSON.stringify({ repository: "whole", paths: ["notes.md", "tmp"] }));
    assert.equal(archive.status, 200);
    const put = await raw(b.r, "PUT", "/v1/files", archive.body, "application/gzip");
    assert.equal(put.status, 200, put.body.toString());

    assert.equal(sh(to, "cat a.txt lib/x.rb s.txt notes.md tmp/fixture"), "two\nlib\nstaged\nscratch\nf\n");
    assert.equal(sh(to, "readlink link"), "a.txt\n");
    assert.equal(sh(to, "test -e junk.txt || echo absent"), "absent\n");
    assert.equal(sh(to, "git log --format=%s"), "second\nfirst\n");
    assert.equal(sh(to, "git status --porcelain"), sh(from, "git status --porcelain").replace(/\?\? junk.txt\n/, ""));

    const escape = await raw(a.r, "POST", "/v1/files/archive", JSON.stringify({ paths: ["../x"] }));
    assert.equal(escape.status, 400);
  });
});
