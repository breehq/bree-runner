import path from "node:path";
import type { HarnessName } from "./config.js";

/**
 * Where each harness keeps a session on disk, relative to its home (ADR 0022).
 * ACP resumes a session by id but can't export one, so moving a session to
 * another sandbox copies these files, and the harness resumes it there.
 */

/** Claude Code names a project's directory after its working directory. */
function claudeProject(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

function codexHome(home: string, env: NodeJS.ProcessEnv): string {
  const dir = env.CODEX_HOME ? path.resolve(env.CODEX_HOME) : path.join(home, ".codex");
  const rel = path.relative(home, dir);
  if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error("CODEX_HOME must be inside HOME");
  return rel;
}

/** The paths, relative to home, that hold the harness's sessions for `cwd`. */
export function sessionPaths(harness: HarnessName, cwd: string, home: string, env: NodeJS.ProcessEnv): string[] {
  switch (harness) {
    case "claude-code":
      return [path.posix.join(".claude/projects", claudeProject(cwd)), ".claude/session-env"];
    case "codex":
      return [path.posix.join(codexHome(home, env), "sessions")];
  }
}

/** Whether an archived path belongs to the harness's sessions, so an import may write it. */
export function isSessionPath(harness: HarnessName, cwd: string, home: string, env: NodeJS.ProcessEnv, rel: string): boolean {
  return sessionPaths(harness, cwd, home, env).some((p) => rel === p || rel.startsWith(p + "/"));
}
