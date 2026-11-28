import { spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import { log } from "./log.js";
import { carried, cleanup, prepare, restore, RepositoryError } from "./repository.js";
import { HttpError } from "./runner.js";
import { extract, pack, safeRelative, type Extracted } from "./tar.js";

/**
 * Copies of the workspace's files, to carry them into another sandbox
 * (ADR 0022): the files git tracks as they are in the working tree, the
 * repository (whole, or only the work origin lacks), and any paths asked for.
 */

export type ArchiveRequest = { paths: string[]; tracked: boolean; repository: "whole" | "local" | null };

export function parseArchiveRequest(body: unknown): ArchiveRequest {
  const b = (body ?? {}) as Record<string, unknown>;
  if (typeof b !== "object" || Array.isArray(b)) throw new HttpError(400, "bad_request", "expected a JSON object");
  const paths = b.paths ?? [];
  if (!Array.isArray(paths) || !paths.every((p) => typeof p === "string")) {
    throw new HttpError(400, "bad_request", "paths must be an array of strings");
  }
  if (b.tracked !== undefined && typeof b.tracked !== "boolean") throw new HttpError(400, "bad_request", "tracked must be a boolean");
  if (b.repository !== undefined && b.repository !== null && b.repository !== "whole" && b.repository !== "local") {
    throw new HttpError(400, "bad_request", 'repository must be "whole" or "local"');
  }
  try {
    paths.forEach(safeRelative);
  } catch (err) {
    throw new HttpError(400, "bad_request", (err as Error).message);
  }
  return { paths: paths as string[], tracked: b.tracked === true, repository: (b.repository as ArchiveRequest["repository"]) ?? null };
}

/** The files git tracks in the workspace. */
function tracked(workspace: string): string[] {
  const r = spawnSync("git", ["-C", workspace, "ls-files", "-z"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new HttpError(409, "not_a_repository", `git ls-files failed: ${(r.stderr || r.error?.message || "").trim()}`);
  return r.stdout.split("\0").filter((p) => p !== "");
}

/**
 * The archive, and which form of the repository it holds. "local" falls back
 * to "whole" when origin can't supply the rest.
 */
export async function archive(workspace: string, req: ArchiveRequest): Promise<{ stream: Readable; repository: string | null }> {
  if (req.repository === "local") {
    try {
      const own = await prepare(workspace);
      if (own) {
        const stream = pack(workspace, [...own, ...req.paths]);
        stream.once("close", () => cleanup(workspace));
        return { stream, repository: "local" };
      }
    } catch (err) {
      cleanup(workspace);
      if (!(err instanceof RepositoryError)) throw err;
      log("warn", "carrying the whole repository", { reason: err.message });
    }
  }
  const whole = req.repository !== null;
  const paths = [...(whole ? [".git"] : []), ...(whole || req.tracked ? tracked(workspace) : []), ...req.paths];
  return { stream: pack(workspace, paths), repository: whole ? "whole" : null };
}

export type Unpacked = Extracted & { repository?: { wants: number } };

/** Extracts an archive into the workspace, then rebuilds a repository it carried as its own work. */
export async function unpack(workspace: string, stream: Readable, limit: number): Promise<Unpacked> {
  const hadGit = existsSync(path.join(workspace, ".git"));
  const result = await extract(stream, workspace, () => true, limit);
  if (!carried(workspace)) return result;
  try {
    return { ...result, repository: await restore(workspace) };
  } catch (err) {
    if (hadGit) cleanup(workspace);
    else rmSync(path.join(workspace, ".git"), { recursive: true, force: true });
    if (err instanceof RepositoryError) throw new HttpError(409, "repository_not_restored", err.message);
    throw err;
  }
}
