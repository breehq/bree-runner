import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

/** Who a turn's commits are by (ADR 0017): the acting principal, set by the core per turn. */
export type GitIdentity = { name: string; email: string };

/**
 * Writes the harness's global git config. Git never guesses an identity
 * (`useConfigOnly`), so a turn without one can't commit until it's given one.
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
