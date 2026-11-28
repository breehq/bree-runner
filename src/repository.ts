import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * A repository's own work, apart from what its origin already has (ADR 0022):
 * a bundle of the commits origin lacks, including one for the index and
 * working tree, plus the refs, HEAD and config. The sandbox it moves into
 * fetches the rest from origin and rebuilds the repository from both.
 */

export const MOVE_DIR = ".git/bree-move";
const TEMP_REFS = "refs/bree-move/";
const FETCH_DEPTH = 50;
const IDENT = { GIT_AUTHOR_NAME: "Bree", GIT_AUTHOR_EMAIL: "bree@localhost", GIT_COMMITTER_NAME: "Bree", GIT_COMMITTER_EMAIL: "bree@localhost" };

export type Manifest = {
  version: 1;
  head: { ref: string } | { sha: string };
  refs: { name: string; sha: string }[];
  worktree: string | null;
  wants: string[];
  bundle: boolean;
};

export class RepositoryError extends Error {}

function git(cwd: string, args: string[], env: Record<string, string> = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", ["-C", cwd, ...args], { env: { ...process.env, ...env }, maxBuffer: 256 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new RepositoryError(`git ${args[0]} failed: ${(stderr || err.message).trim()}`));
      else resolve(stdout);
    });
  });
}

async function attempt(cwd: string, args: string[]): Promise<string | null> {
  try {
    return (await git(cwd, args)).trim();
  } catch {
    return null;
  }
}

function lines(out: string): string[] {
  return out.split("\n").filter((l) => l !== "");
}

function refs(out: string): { sha: string; name: string }[] {
  return lines(out).map((l) => {
    const [sha = "", name = ""] = l.split(" ");
    return { sha, name };
  });
}

/**
 * Writes the repository's own work into `MOVE_DIR` and returns the paths to
 * carry, or null when it has nothing origin can supply the rest of.
 */
export async function prepare(workspace: string): Promise<string[] | null> {
  if ((await attempt(workspace, ["rev-parse", "--verify", "-q", "HEAD"])) === null) return null;
  const remotes = refs(await git(workspace, ["for-each-ref", "--format=%(objectname) %(refname)", "refs/remotes"]));
  if (remotes.length === 0 || (await attempt(workspace, ["remote", "get-url", "origin"])) === null) return null;

  const dir = path.join(workspace, MOVE_DIR);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  try {
    const symbolic = await attempt(workspace, ["symbolic-ref", "-q", "HEAD"]);
    const headSha = (await git(workspace, ["rev-parse", "HEAD"])).trim();
    if (symbolic === null) await git(workspace, ["update-ref", TEMP_REFS + "head", headSha]);
    const worktree = (await git(workspace, ["stash", "create"], IDENT)).trim() || null;
    if (worktree) await git(workspace, ["update-ref", TEMP_REFS + "worktree", worktree]);

    const own = refs(await git(workspace, ["for-each-ref", "--format=%(objectname) %(refname)", "refs/heads", "refs/stash", TEMP_REFS]));
    const refNames = own.map((r) => r.name);
    const local = new Set(lines(await git(workspace, ["rev-list", ...refNames, "--not", "--remotes"])));
    const boundary = lines(await git(workspace, ["rev-list", "--boundary", ...refNames, "--not", "--remotes"]))
      .filter((l) => l.startsWith("-"))
      .map((l) => l.slice(1));
    const wants = new Set([...boundary, ...own.filter((r) => !local.has(r.sha)).map((r) => r.sha), ...remotes.map((r) => r.sha)]);

    const bundle = local.size > 0;
    if (bundle) await git(workspace, ["bundle", "create", "-q", path.join(dir, "repository.bundle"), ...refNames, "--not", "--remotes"]);
    copyFileSync(path.join(workspace, ".git", "config"), path.join(dir, "config"));

    const manifest: Manifest = {
      version: 1,
      head: symbolic === null ? { sha: headSha } : { ref: symbolic },
      refs: [...own.filter((r) => !r.name.startsWith(TEMP_REFS)), ...remotes],
      worktree,
      wants: [...wants],
      bundle,
    };
    writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest));
    return [MOVE_DIR];
  } finally {
    for (const name of ["head", "worktree"]) await attempt(workspace, ["update-ref", "-d", TEMP_REFS + name]);
  }
}

export function cleanup(workspace: string): void {
  rmSync(path.join(workspace, MOVE_DIR), { recursive: true, force: true });
}

export function carried(workspace: string): boolean {
  return existsSync(path.join(workspace, MOVE_DIR, "manifest.json"));
}

/**
 * Rebuilds the repository from a carried `MOVE_DIR`: fetches what origin has,
 * unbundles the rest, then sets refs, HEAD, the index and the working tree.
 * Returns how many commits the bundle held.
 */
export async function restore(workspace: string): Promise<{ wants: number }> {
  const dir = path.join(workspace, MOVE_DIR);
  const m = JSON.parse(readFileSync(path.join(dir, "manifest.json"), "utf8")) as Manifest;
  if (m.version !== 1) throw new RepositoryError(`unknown repository manifest version ${m.version}`);

  await git(workspace, ["init", "-q"]);
  copyFileSync(path.join(dir, "config"), path.join(workspace, ".git", "config"));
  if (m.wants.length > 0) await git(workspace, ["fetch", "-q", "--no-tags", `--depth=${FETCH_DEPTH}`, "origin", ...m.wants]);
  if (m.bundle) await git(workspace, ["bundle", "unbundle", path.join(dir, "repository.bundle")]);

  for (const r of m.refs) {
    if (r.name.startsWith("refs/remotes/") && (await attempt(workspace, ["cat-file", "-e", r.sha + "^{commit}"])) === null) continue;
    await git(workspace, ["update-ref", r.name, r.sha]);
  }
  if ("ref" in m.head) await git(workspace, ["symbolic-ref", "HEAD", m.head.ref]);
  else await git(workspace, ["update-ref", "--no-deref", "HEAD", m.head.sha]);

  if (m.worktree) {
    await git(workspace, ["read-tree", "-u", "--reset", m.worktree]);
    await git(workspace, ["read-tree", "--reset", m.worktree + "^2"]);
  } else {
    await git(workspace, ["read-tree", "-u", "--reset", "HEAD"]);
  }
  await git(workspace, ["update-index", "-q", "--refresh"]).catch(() => undefined);
  cleanup(workspace);
  return { wants: m.wants.length };
}
