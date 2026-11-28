import { readFileSync } from "node:fs";
import path from "node:path";

export type HarnessName = "claude-code" | "codex";
export const HARNESSES: readonly HarnessName[] = ["claude-code", "codex"];

export type Config = {
  port: number;
  host: string;
  stateDir: string;
  actorId: () => string;
  publicKey: string;
  jwtAlg: string;
  jwtIssuer: string | undefined;
  maxTokenLifetimeSec: number;
  clockToleranceSec: number;
  requestTimeoutMs: number;
  maxWaitSec: number;
  maxBodyBytes: number;
  harnessCommands: Record<HarnessName, string[]>;
  /** The workspace, which file archives are relative to. */
  workspace: string;
  /** The harnesses' home, which session archives are relative to. */
  home: string;
  maxArchiveBytes: number;
};

export class ConfigError extends Error {}

function int(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) throw new ConfigError(`${name} must be a non-negative integer`);
  return value;
}

/** A JSON array of strings, or a whitespace-separated command line. */
export function parseCommand(raw: string): string[] {
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    const parsed: unknown = JSON.parse(trimmed);
    if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every((s) => typeof s === "string")) {
      throw new ConfigError(`harness command must be a non-empty JSON array of strings: ${raw}`);
    }
    return parsed;
  }
  const parts = trimmed.split(/\s+/).filter(Boolean);
  if (parts.length === 0) throw new ConfigError("harness command is empty");
  return parts;
}

// Read on every call: actors restore from the golden actor's memory, and Substrate rewrites these files on each wake.
function actorId(env: NodeJS.ProcessEnv): () => string {
  const fixed = env.BREE_ACTOR_ID;
  if (fixed) return () => fixed;
  const dir = env.BREE_ACTOR_METADATA_DIR;
  if (!dir) throw new ConfigError("BREE_ACTOR_ID or BREE_ACTOR_METADATA_DIR is required");
  return () => {
    const read = (name: string) => readFileSync(path.join(dir, name), "utf8").trim();
    return `${read("atespace")}/${read("name")}`;
  };
}

function publicKey(env: NodeJS.ProcessEnv): string {
  if (env.BREE_CORE_PUBLIC_KEY) return env.BREE_CORE_PUBLIC_KEY;
  if (env.BREE_CORE_PUBLIC_KEY_FILE) return readFileSync(env.BREE_CORE_PUBLIC_KEY_FILE, "utf8");
  throw new ConfigError("BREE_CORE_PUBLIC_KEY or BREE_CORE_PUBLIC_KEY_FILE is required");
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    port: int(env, "BREE_RUNNER_PORT", 80),
    host: env.BREE_RUNNER_HOST || "0.0.0.0",
    stateDir: path.resolve(env.BREE_STATE_DIR || "/var/lib/bree-runner"),
    actorId: actorId(env),
    publicKey: publicKey(env),
    jwtAlg: env.BREE_JWT_ALG || "EdDSA",
    jwtIssuer: env.BREE_JWT_ISSUER || undefined,
    maxTokenLifetimeSec: int(env, "BREE_JWT_MAX_LIFETIME_SEC", 300),
    clockToleranceSec: int(env, "BREE_JWT_CLOCK_TOLERANCE_SEC", 5),
    requestTimeoutMs: int(env, "BREE_REQUEST_TIMEOUT_MS", 300_000),
    maxWaitSec: int(env, "BREE_EVENTS_MAX_WAIT_SEC", 60),
    maxBodyBytes: int(env, "BREE_MAX_BODY_BYTES", 10 * 1024 * 1024),
    workspace: path.resolve(env.BREE_WORKSPACE_DIR || "/workspace"),
    home: path.resolve(env.HOME || "/root"),
    maxArchiveBytes: int(env, "BREE_MAX_ARCHIVE_BYTES", 2 * 1024 * 1024 * 1024),
    harnessCommands: {
      "claude-code": parseCommand(env.BREE_HARNESS_CMD_CLAUDE_CODE || "claude-agent-acp"),
      codex: parseCommand(env.BREE_HARNESS_CMD_CODEX || "codex-acp"),
    },
  };
}
