import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

/** Who commits are by (ADR 0017): the person the agent acts for, set by the core. */
export type GitIdentity = { name: string; email: string };

/**
 * Writes the harness's global git config. Git never guesses an identity
 * (`useConfigOnly`), so without one nothing can be committed.
 */
export function writeGitConfig(file: string, identity: GitIdentity | null): void {
  const lines = ["[user]", "\tuseConfigOnly = true"];
  if (identity) lines.push(`\tname = ${quote(identity.name)}`, `\temail = ${quote(identity.email)}`);
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, lines.join("\n") + "\n");
  renameSync(tmp, file);
}

function quote(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}
