import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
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

describe("builtin tools", () => {
  test("off for claude-code passes the tools option on new and resume; codex refuses", async () => {
    const stateDir = path.join(tempDir("runner"), "state");
    const first = await setup({}, stateDir);
    assert.equal((await first.c.req("PUT", "/v1/session", { harness: "codex", cwd: first.cwd, builtin_tools: false })).status, 400);
    assert.equal((await first.c.req("PUT", "/v1/session", { harness: "claude-code", cwd: first.cwd, builtin_tools: false })).status, 200);
    await prompt(first.c, "m1", "meta?");
    const { all } = await first.c.waitFor(isRunEnd);
    assert.match(agentText(all), /meta=\{"claudeCode":\{"options":\{"tools":\[\]\}\}\}$/);

    await first.r.kill();
    const second = await setup({}, stateDir);
    await prompt(second.c, "m2", "meta again?");
    const { event: started } = await second.c.waitFor((e) => e.type === "harness_started" && e.resumed);
    const again = await second.c.waitFor(isRunEnd, started.seq);
    assert.match(agentText(again.all), /meta=\{"claudeCode":\{"options":\{"tools":\[\]\}\}\}$/);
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
