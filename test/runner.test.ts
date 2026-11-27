import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { generateKeyPair } from "jose";
import {

  agentText,
  client,
  keys,
  principal,
  startRunner,
  tempDir,
  text,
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
  test("healthz is open; /v0 requires a valid, unused token for this actor", async () => {
    const { r } = await setup();
    const get = async (auth?: string) =>
      (await fetch(`${r.base}/v0/info`, { headers: auth ? { authorization: `Bearer ${auth}` } : {} })).status;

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

describe("turns", () => {
  test("runs a turn, streams events, and resumes from a cursor", async () => {
    const { c, cwd } = await setup();
    const s = await c.req("PUT", "/v0/session", { harness: "claude-code", model: "fake-large", cwd });
    assert.equal(s.status, 200, JSON.stringify(s.body));
    assert.equal(s.body.harness_state, "ready");
    assert.ok(s.body.acp_session_id);
    assert.equal((await c.req("PUT", "/v0/session", { harness: "claude-code", model: "fake-large", cwd })).status, 200);
    assert.equal((await c.req("PUT", "/v0/session", { harness: "codex", cwd })).status, 409);

    const startSeq = (await c.req("GET", "/v0/info")).body.last_seq;
    const live = c.events(startSeq, 3);
    const t = await c.req("POST", "/v0/turns", { turn_id: "t1", principal, prompt: text("hi") });
    assert.equal(t.status, 202);
    assert.equal(t.body.turn_id, "t1");

    const { all } = await c.waitFor((e) => e.type === "turn_completed", startSeq);
    assert.deepEqual(
      all.map((e) => e.type),
      ["turn_started", "acp_update", "acp_update", "acp_update", "acp_update", "turn_completed"],
    );
    assert.ok(all.every((e, i) => e.seq === startSeq + 1 + i), "dense, increasing seq");
    assert.ok(all.every((e) => e.turn_id === "t1"));
    assert.equal(all.at(-1).stop_reason, "end_turn");
    assert.deepEqual(all[0].principal, principal);
    assert.equal(agentText(all), "Hello from fake (model=fake-large history=1 loads=0)");
    assert.equal(all[3].acp.update.sessionUpdate, "tool_call");
    assert.equal(all[3].acp.sessionId, s.body.acp_session_id, "ACP params relayed verbatim");

    const streamed = await live;
    assert.deepEqual(streamed.map((e) => e.seq), all.map((e) => e.seq), "long-poll streamed the turn live");

    const mid = all[2].seq;
    const resumed = await c.events(mid);
    assert.deepEqual(resumed.map((e) => e.seq), all.filter((e) => e.seq > mid).map((e) => e.seq));

    const again = await c.req("POST", "/v0/turns", { turn_id: "t1", principal, prompt: text("hi") });
    assert.equal(again.status, 202);
    assert.equal(again.body.started_seq, t.body.started_seq);
    assert.equal(again.body.state, "completed");
    const log = (await c.events(0)).filter((e) => e.type === "turn_started");
    assert.equal(log.length, 1, "repeat did not start a second turn");
  });

  test("409 while busy, cancel stops the turn", async () => {
    const { c, cwd } = await setup();
    await c.req("POST", "/v0/turns", { turn_id: "early", principal, prompt: text("x") }).then((r) => {
      assert.equal(r.status, 409);
      assert.equal(r.body.error, "session_not_configured");
    });
    await c.req("PUT", "/v0/session", { harness: "codex", cwd });
    assert.equal((await c.req("POST", "/v0/turns", { turn_id: "slow-1", principal, prompt: text("slow") })).status, 202);
    await c.waitFor((e) => e.type === "acp_update" && e.acp.update.sessionUpdate === "tool_call");

    const busy = await c.req("POST", "/v0/turns", { turn_id: "t2", principal, prompt: text("hi") });
    assert.equal(busy.status, 409);
    assert.equal(busy.body.active_turn_id, "slow-1");

    assert.equal((await c.req("POST", "/v0/turns/slow-1/cancel")).status, 202);
    const { event } = await c.waitFor((e) => e.type === "turn_completed");
    assert.equal(event.stop_reason, "cancelled");
    assert.equal((await c.req("POST", "/v0/turns/slow-1/cancel")).status, 200, "cancel is idempotent");
    assert.equal((await c.req("POST", "/v0/turns/nope/cancel")).status, 404);
    assert.equal((await c.req("POST", "/v0/turns", { turn_id: "t2", principal, prompt: text("hi") })).status, 202);
  });
});

describe("system prompt", () => {
  test("is appended on session/new and again on session/load after a restart", async () => {
    const stateDir = path.join(tempDir("runner"), "state");
    const first = await setup({}, stateDir);
    const body = { harness: "claude-code", cwd: first.cwd, system_prompt: "You are the front agent." };
    assert.equal((await first.c.req("PUT", "/v0/session", body)).status, 200);
    assert.equal((await first.c.req("PUT", "/v0/session", { ...body, system_prompt: "other" })).status, 409);
    await first.c.req("POST", "/v0/turns", { turn_id: "s1", principal, prompt: text("system?") });
    const { all } = await first.c.waitFor((e) => e.type === "turn_completed");
    assert.match(agentText(all), /system=append:You are the front agent\.$/);

    await first.r.kill();
    const second = await setup({}, stateDir);
    await second.c.req("GET", "/healthz");
    await second.c.req("POST", "/v0/turns", { turn_id: "s2", principal, prompt: text("system again?") });
    const after2 = await second.c.waitFor((e) => e.type === "turn_completed" && e.turn_id === "s2");
    assert.match(agentText(after2.all.filter((e) => e.turn_id === "s2")), /loads=1\) system=append:You are the front agent\.$/);
  });
});

describe("builtin tools", () => {
  test("off for claude-code passes the tools option on new and load; codex refuses", async () => {
    const stateDir = path.join(tempDir("runner"), "state");
    const first = await setup({}, stateDir);
    assert.equal((await first.c.req("PUT", "/v0/session", { harness: "codex", cwd: first.cwd, builtin_tools: false })).status, 400);
    assert.equal((await first.c.req("PUT", "/v0/session", { harness: "claude-code", cwd: first.cwd, builtin_tools: false })).status, 200);
    await first.c.req("POST", "/v0/turns", { turn_id: "m1", principal, prompt: text("meta?") });
    const { all } = await first.c.waitFor((e) => e.type === "turn_completed");
    assert.match(agentText(all), /meta=\{"claudeCode":\{"options":\{"tools":\[\]\}\}\}$/);

    await first.r.kill();
    const second = await setup({}, stateDir);
    await second.c.req("GET", "/healthz");
    await second.c.req("POST", "/v0/turns", { turn_id: "m2", principal, prompt: text("meta again?") });
    const again = await second.c.waitFor((e) => e.type === "turn_completed" && e.turn_id === "m2");
    assert.match(agentText(again.all.filter((e) => e.turn_id === "m2")), /meta=\{"claudeCode":\{"options":\{"tools":\[\]\}\}\}$/);
  });
});

describe("model credential", () => {
  test("the harness gets only the session's credential variable, as a placeholder", async () => {
    const { c, cwd } = await setup({ ANTHROPIC_API_KEY: "sk-real-leaked", OPENAI_API_KEY: "sk-other" });
    assert.equal((await c.req("PUT", "/v0/session", { harness: "claude-code", cwd, model_credential: "openai_api_key" })).status, 400);
    assert.equal((await c.req("PUT", "/v0/session", { harness: "claude-code", cwd, model_credential: "anthropic_oauth_token" })).status, 200);
    await c.req("POST", "/v0/turns", { turn_id: "k1", principal, prompt: text("credential?") });
    const { all } = await c.waitFor((e) => e.type === "turn_completed");
    assert.match(agentText(all), /env=CLAUDE_CODE_OAUTH_TOKEN:placeholder$/);
  });
});

describe("git identity", () => {
  test("each turn's commits are by its principal, and git never guesses one", async () => {
    const { c, cwd, stateDir } = await setup();
    assert.equal((await c.req("PUT", "/v0/session", { harness: "claude-code", cwd })).status, 200);
    const gitconfig = path.join(stateDir, "gitconfig");
    const read = (key: string) => {
      const r = spawnSync("git", ["config", "--global", key], { env: { ...process.env, GIT_CONFIG_GLOBAL: gitconfig } });
      return r.status === 0 ? r.stdout.toString().trim() : null;
    };

    const ada = { name: 'Ada "the" Lovelace', email: "1+ada@users.noreply.github.com" };
    await c.req("POST", "/v0/turns", { turn_id: "g1", principal, prompt: text("gitconfig?"), git: ada });
    const { all } = await c.waitFor((e) => e.type === "turn_completed" && e.turn_id === "g1");
    assert.match(agentText(all.filter((e) => e.turn_id === "g1")), new RegExp(`gitconfig=${gitconfig}$`));
    assert.equal(read("user.name"), ada.name);
    assert.equal(read("user.email"), ada.email);
    assert.equal(read("user.useConfigOnly"), "true");

    await c.req("POST", "/v0/turns", { turn_id: "g2", principal, prompt: text("hi") });
    await c.waitFor((e) => e.type === "turn_completed" && e.turn_id === "g2");
    assert.equal(read("user.email"), null, "a turn without an identity doesn't inherit the last one");
    assert.equal(read("user.useConfigOnly"), "true");

    const bad = await c.req("POST", "/v0/turns", { turn_id: "g3", principal, prompt: text("hi"), git: { name: "x\n[core]", email: "e" } });
    assert.equal(bad.status, 400);
  });
});

describe("workload", () => {
  test("services start and stay up; exec runs commands; both need a token", async () => {
    const { r, c, stateDir } = await setup();
    const marker = path.join(stateDir, "..", "ready-marker");
    assert.equal((await fetch(`${r.base}/v0/exec`, { method: "POST", body: "{}" })).status, 401);

    const started = await c.req("POST", "/v0/services", {
      services: { db: { run: `sleep 0.3 && touch ${marker} && sleep 600`, ready: `test -f ${marker}` } },
    });
    assert.equal(started.status, 200);
    assert.deepEqual(started.body.services.db, { ready: true, exited: null });

    const again = await c.req("POST", "/v0/services", { services: { db: { run: "exit 1", ready: "true" } } });
    assert.deepEqual(again.body.services.db, { ready: true, exited: null }, "a running service isn't restarted");

    const dies = await c.req("POST", "/v0/services", { services: { broken: { run: "exit 3", ready: "false" } } });
    assert.equal(dies.status, 502);
    assert.equal(dies.body.error, "service_exited");

    const ok = await c.req("POST", "/v0/exec", { command: "echo seeded $ROWS && exit 0", env: { ROWS: "42" } });
    assert.equal(ok.body.exit_code, 0);
    assert.match(ok.body.output, /seeded 42/);
    const bad = await c.req("POST", "/v0/exec", { command: "echo nope >&2; exit 7" });
    assert.equal(bad.body.exit_code, 7);
    assert.match(bad.body.output, /nope/);
  });
});

describe("permissions", () => {
  test("the core answers a permission request", async () => {
    const { c, cwd } = await setup();
    await c.req("PUT", "/v0/session", { harness: "claude-code", cwd });
    await c.req("POST", "/v0/turns", { turn_id: "p1", principal, prompt: text("permission please") });
    const { event: req } = await c.waitFor((e) => e.type === "permission_request");
    assert.equal(req.turn_id, "p1");
    assert.deepEqual(req.acp.options.map((o: any) => o.optionId), ["allow", "reject"]);

    assert.equal((await c.req("POST", `/v0/permissions/${req.request_id}`, { option_id: "maybe" })).status, 400);
    assert.equal((await c.req("POST", `/v0/permissions/${req.request_id}`, { option_id: "allow" })).status, 200);
    assert.equal((await c.req("POST", `/v0/permissions/${req.request_id}`, { option_id: "allow" })).status, 200);
    assert.equal((await c.req("POST", `/v0/permissions/${req.request_id}`, { option_id: "reject" })).status, 409);
    assert.equal((await c.req("POST", `/v0/permissions/${randomUUID()}`, { option_id: "allow" })).status, 404);

    const { all } = await c.waitFor((e) => e.type === "turn_completed", req.seq);
    const resolved = all.find((e) => e.type === "permission_resolved");
    assert.equal(resolved.by, "core");
    assert.match(agentText(all), /permission=allow/);
  });

  test("an unanswered request times out and is rejected", async () => {
    const { c, cwd } = await setup({ BREE_PERMISSION_TIMEOUT_MS: "300" });
    await c.req("PUT", "/v0/session", { harness: "claude-code", cwd });
    await c.req("POST", "/v0/turns", { turn_id: "p2", principal, prompt: text("permission please") });
    const { all } = await c.waitFor((e) => e.type === "turn_completed");
    const resolved = all.find((e) => e.type === "permission_resolved");
    assert.equal(resolved.by, "timeout");
    assert.deepEqual(resolved.outcome, { outcome: "selected", optionId: "reject" });
    assert.match(agentText(all), /permission=reject/);
  });
});

describe("restarts", () => {
  test("cold restart reloads the ACP session and continues the log", async () => {
    const first = await setup();
    const { c, cwd, stateDir } = first;
    await c.req("PUT", "/v0/session", { harness: "claude-code", model: "fake-large", cwd });
    await c.req("POST", "/v0/turns", { turn_id: "a", principal, prompt: text("one") });
    await c.waitFor((e) => e.type === "turn_completed");
    const before = (await c.req("GET", "/v0/info")).body;

    first.r.proc.kill("SIGTERM");
    assert.equal((await fetch(`${first.r.base}/healthz`)).status, 200, "SIGTERM is ignored");
    await first.r.kill("SIGKILL");

    const second = await setup({}, stateDir);
    const c2 = second.c;
    const wake = (await (await fetch(`${second.r.base}/healthz`)).json()) as any;
    assert.equal(wake.wake_count, 2);
    const { event: restarted, all } = await c2.waitFor((e) => e.type === "harness_restarted", before.last_seq);
    assert.equal(all[0].seq, before.last_seq + 1, "seq continues across the restart");
    assert.equal(restarted.acp_session_id, before.acp_session_id);
    assert.ok(!all.some((e) => e.type === "acp_update"), "session/load replay is not relayed");

    const info = (await c2.req("GET", "/v0/info")).body;
    assert.equal(info.acp_session_id, before.acp_session_id);
    assert.equal(info.harness_state, "ready");

    assert.equal((await c2.req("POST", "/v0/turns", { turn_id: "a", principal, prompt: text("one") })).body.state, "completed");
    await c2.req("POST", "/v0/turns", { turn_id: "b", principal, prompt: text("two") });
    const done = await c2.waitFor((e) => e.type === "turn_completed" && e.turn_id === "b", restarted.seq);
    assert.equal(agentText(done.all), "Hello from fake (model=fake-large history=3 loads=1)");

    const onDisk = readFileSync(path.join(stateDir, "events.ndjson"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(onDisk.map((e) => e.seq), onDisk.map((_, i) => i + 1));
  });

  test("a turn in flight at a cold restart is failed", async () => {
    const first = await setup();
    await first.c.req("PUT", "/v0/session", { harness: "claude-code", cwd: first.cwd });
    await first.c.req("POST", "/v0/turns", { turn_id: "inflight", principal, prompt: text("slow") });
    await first.c.waitFor((e) => e.type === "acp_update");
    await first.r.kill("SIGKILL");

    const second = await setup({}, first.stateDir);
    const { event } = await second.c.waitFor((e) => e.type === "turn_failed");
    assert.equal(event.turn_id, "inflight");
    const t = await second.c.req("POST", "/v0/turns", { turn_id: "next", principal, prompt: text("hi") });
    assert.equal(t.status, 202, "not busy after recovery; the turn itself restarts the harness");
    await second.c.waitFor((e) => e.type === "turn_completed" && e.turn_id === "next");
  });

  test("a harness crash fails the turn and the next wake restarts it", async () => {
    const { r, c, cwd } = await setup();
    await c.req("PUT", "/v0/session", { harness: "codex", cwd });
    await c.req("POST", "/v0/turns", { turn_id: "boom", principal, prompt: text("crash") });
    const { event } = await c.waitFor((e) => e.type === "turn_failed");
    assert.equal(event.turn_id, "boom");
    await fetch(`${r.base}/healthz`);
    await c.waitFor((e) => e.type === "harness_restarted", event.seq);
    await c.req("POST", "/v0/turns", { turn_id: "after", principal, prompt: text("hi") });
    const done = await c.waitFor((e) => e.type === "turn_completed" && e.turn_id === "after", event.seq);
    assert.match(agentText(done.all), /loads=1/);
  });
});

