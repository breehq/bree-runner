import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { createGunzip, createGzip } from "node:zlib";

/**
 * Gzipped tar archives of files, directories and symlinks: what moves a
 * workspace and a harness's session between sandboxes (ADR 0022). Long names
 * use PAX headers; nothing else of PAX is written or honored.
 */

const BLOCK = 512;

export class ArchiveError extends Error {}

function octal(n: number, width: number): string {
  return n.toString(8).padStart(width - 1, "0") + "\0";
}

function header(name: string, type: string, size: number, mode: number, mtime: number, linkname = ""): Buffer {
  const b = Buffer.alloc(BLOCK);
  b.write(name.slice(0, 100), 0, "utf8");
  b.write(octal(mode & 0o7777, 8), 100);
  b.write(octal(0, 8), 108);
  b.write(octal(0, 8), 116);
  b.write(octal(size, 12), 124);
  b.write(octal(Math.floor(mtime), 12), 136);
  b.write("        ", 148);
  b.write(type, 156);
  b.write(linkname.slice(0, 100), 157, "utf8");
  b.write("ustar\0", 257);
  b.write("00", 263);
  let sum = 0;
  for (const byte of b) sum += byte;
  b.write(octal(sum, 7) + " ", 148);
  return b;
}

function pad(size: number): Buffer {
  return Buffer.alloc((BLOCK - (size % BLOCK)) % BLOCK);
}

function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  let len = body.length + 1;
  while (String(len).length + Buffer.byteLength(body) !== len) len = String(len).length + Buffer.byteLength(body);
  return `${len}${body}`;
}

function* entry(name: string, type: string, mode: number, mtime: number, data: Buffer, linkname = ""): Generator<Buffer> {
  if (Buffer.byteLength(name) > 100 || Buffer.byteLength(linkname) > 100) {
    const pax = Buffer.from(paxRecord("path", name) + (linkname ? paxRecord("linkpath", linkname) : ""));
    yield header("PaxHeader", "x", pax.length, 0o644, mtime);
    yield pax;
    yield pad(pax.length);
  }
  yield header(name, type, data.length, mode, mtime, linkname);
  if (data.length > 0) {
    yield data;
    yield pad(data.length);
  }
}

/** The entries for `rel` under `root`, recursively. Paths that don't exist are skipped. */
function* walk(root: string, rel: string): Generator<Buffer> {
  const full = path.join(root, rel);
  let st;
  try {
    st = lstatSync(full);
  } catch {
    return;
  }
  const mtime = st.mtimeMs / 1000;
  if (st.isSymbolicLink()) {
    yield* entry(rel, "2", 0o777, mtime, Buffer.alloc(0), readlinkSync(full));
  } else if (st.isDirectory()) {
    yield* entry(rel + "/", "5", st.mode, mtime, Buffer.alloc(0));
    for (const child of readdirSync(full).sort()) yield* walk(root, path.posix.join(rel, child));
  } else if (st.isFile()) {
    yield* entry(rel, "0", st.mode, mtime, readFileSync(full));
  }
}

/** A gzipped tar of `paths`, relative to `root`, each once. */
export function pack(root: string, paths: Iterable<string>): Readable {
  const seen = new Set<string>();
  function* all(): Generator<Buffer> {
    for (const p of paths) {
      const rel = safeRelative(p);
      if (seen.has(rel)) continue;
      seen.add(rel);
      yield* walk(root, rel);
    }
    yield Buffer.alloc(BLOCK * 2);
  }
  return Readable.from(all()).pipe(createGzip());
}

/** A path relative to an archive's root, refused if it would leave it. */
export function safeRelative(p: string): string {
  const rel = path.posix.normalize(p.replace(/^\.\/+/, "")).replace(/\/+$/, "");
  if (rel === "" || rel === "." || path.posix.isAbsolute(rel) || rel === ".." || rel.startsWith("../")) {
    throw new ArchiveError(`${JSON.stringify(p)} isn't a path inside the archive's root`);
  }
  return rel;
}

/** Reads exactly the bytes asked for from a stream of chunks. */
class Reader {
  private buffered: Buffer[] = [];
  private length = 0;
  private readonly it: AsyncIterator<Buffer>;
  constructor(stream: AsyncIterable<Buffer>) {
    this.it = stream[Symbol.asyncIterator]();
  }
  async read(n: number): Promise<Buffer | null> {
    while (this.length < n) {
      const next = await this.it.next();
      if (next.done) return null;
      this.buffered.push(next.value);
      this.length += next.value.length;
    }
    const all = Buffer.concat(this.buffered);
    this.buffered = [all.subarray(n)];
    this.length = all.length - n;
    return all.subarray(0, n);
  }
}

function field(b: Buffer, start: number, len: number): string {
  const s = b.subarray(start, start + len).toString("utf8");
  const nul = s.indexOf("\0");
  return nul === -1 ? s : s.slice(0, nul);
}

function parsePax(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let rest = data.toString("utf8");
  while (rest.length > 0) {
    const space = rest.indexOf(" ");
    const len = Number(rest.slice(0, space));
    if (!Number.isInteger(len) || len <= 0) break;
    const record = rest.slice(space + 1, len - 1);
    const eq = record.indexOf("=");
    out[record.slice(0, eq)] = record.slice(eq + 1);
    rest = rest.slice(len);
  }
  return out;
}

/** Refuses to write through a symlink: every existing ancestor under root must be a real directory. */
function checkAncestors(root: string, rel: string): void {
  let dir = root;
  for (const part of rel.split("/").slice(0, -1)) {
    dir = path.join(dir, part);
    try {
      if (!lstatSync(dir).isDirectory()) throw new ArchiveError(`${rel}: ${path.relative(root, dir)} isn't a directory`);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
  }
}

export type Extracted = { files: number; bytes: number };

/**
 * Extracts a gzipped tar into `root`. Entries must stay inside it, and `allow`
 * says which relative paths may be written. Existing files are replaced.
 */
export async function extract(stream: Readable, root: string, allow: (rel: string) => boolean, limit: number): Promise<Extracted> {
  const gunzip = stream.pipe(createGunzip());
  stream.on("error", (err) => gunzip.destroy(err));
  const r = new Reader(gunzip);
  const result: Extracted = { files: 0, bytes: 0 };
  let pax: Record<string, string> = {};
  try {
    for (;;) {
      const h = await r.read(BLOCK);
      if (h === null || h.every((byte) => byte === 0)) break;
      const size = parseInt(field(h, 124, 12).trim() || "0", 8);
      const type = field(h, 156, 1) || "0";
      const data = (await r.read(size + pad(size).length))?.subarray(0, size);
      if (data === undefined || data.length !== size) throw new ArchiveError("the archive is truncated");
      result.bytes += size;
      if (result.bytes > limit) throw new ArchiveError(`the archive holds more than ${limit} bytes`);
      if (type === "x") {
        pax = parsePax(data);
        continue;
      }
      const prefix = field(h, 345, 155);
      const name = pax.path ?? (prefix ? `${prefix}/${field(h, 0, 100)}` : field(h, 0, 100));
      const linkname = pax.linkpath ?? field(h, 157, 100);
      pax = {};
      if (type === "g") continue;
      const rel = safeRelative(name);
      if (!allow(rel)) throw new ArchiveError(`${rel} may not be written here`);
      checkAncestors(root, rel);
      const full = path.join(root, rel);
      const mode = parseInt(field(h, 100, 8).trim() || "644", 8) & 0o777;
      const mtime = parseInt(field(h, 136, 12).trim() || "0", 8);
      if (type === "5") {
        try {
          if (!lstatSync(full).isDirectory()) rmSync(full, { force: true });
        } catch {
          // Missing: made below.
        }
        mkdirSync(full, { recursive: true, mode });
        continue;
      }
      mkdirSync(path.dirname(full), { recursive: true });
      rmSync(full, { force: true });
      if (type === "2") {
        symlinkSync(linkname, full);
      } else if (type === "0" || type === "7") {
        writeFileSync(full, data, { mode });
        utimesSync(full, mtime, mtime);
      } else {
        throw new ArchiveError(`${rel}: only files, directories and symlinks are supported`);
      }
      result.files += 1;
    }
  } finally {
    gunzip.destroy();
  }
  return result;
}
