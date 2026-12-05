#!/usr/bin/env node
import { Workload } from "./workload.js";
import { readFileSync } from "node:fs";
import { Authenticator } from "./auth.js";
import { ConfigError, loadConfig } from "./config.js";
import { EventLog } from "./eventlog.js";
import { Fence } from "./fence.js";
import { log } from "./log.js";
import { Runner } from "./runner.js";
import { createRunnerServer } from "./server.js";

const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };

async function main(): Promise<void> {
  const config = loadConfig();
  const safeActorId = () => { try { return config.actorId(); } catch { return null; } };
  const auth = new Authenticator({
    publicKey: config.publicKey,
    alg: config.jwtAlg,
    audience: config.actorId,
    issuer: config.jwtIssuer,
    maxLifetimeSec: config.maxTokenLifetimeSec,
    clockToleranceSec: config.clockToleranceSec,
  });
  await auth.init();
  const events = new EventLog(config.stateDir);
  const fence = new Fence(config.stateDir);
  const runner = new Runner(config, events, { name: "bree-runner", version: pkg.version }, fence);
  runner.recover();
  const workload = new Workload(events);
  workload.recover();

  const server = createRunnerServer({ config, auth, fence, events, runner, workload });
  server.listen(config.port, config.host, () => {
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : config.port;
    log("info", "listening", { port, state_dir: config.stateDir, actor_id: safeActorId() });
  });

  // Substrate sends SIGTERM on eviction; the core suspends the actor instead of letting it exit.
  process.on("SIGTERM", () => {
    log("info", "ignoring SIGTERM");
    events.append("signal", { signal: "SIGTERM" });
  });
  process.on("SIGINT", () => {
    log("info", "SIGINT: exiting");
    runner.shutdown();
    events.close();
    process.exit(0);
  });
}

main().catch((err: Error) => {
  log("error", err instanceof ConfigError ? `config: ${err.message}` : "fatal", { error: err.stack });
  process.exit(1);
});
