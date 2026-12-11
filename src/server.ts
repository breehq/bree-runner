import { createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { AuthError, type Authenticator } from "./auth.js";
import type { Config } from "./config.js";
import type { EventLog } from "./eventlog.js";
import type { Fence } from "./fence.js";
import { log } from "./log.js";
import { HttpError, type Runner } from "./runner.js";
import type { Workload } from "./workload.js";
import type { Readable } from "node:stream";
import { archive, parseArchiveRequest, unpack } from "./files.js";
import { ArchiveError } from "./tar.js";

type Deps = { config: Config; auth: Authenticator; fence: Fence; events: EventLog; runner: Runner; workload: Workload };

function send(res: ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(json) });
  res.end(json);
}

async function readJson(req: IncomingMessage, limit: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, "too_large", `body exceeds ${limit} bytes`);
    chunks.push(chunk);
  }
  if (size === 0) return null;
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "bad_json", "the body is not valid JSON");
  }
}

function sendArchive(res: ServerResponse, stream: Readable, headers: Record<string, string> = {}): void {
  res.writeHead(200, { "content-type": "application/gzip", "cache-control": "no-store", ...headers });
  stream.on("error", (err) => {
    log("error", "archive failed", { error: err.message });
    res.destroy(err);
  });
  stream.pipe(res);
}

async function receiveArchive<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ArchiveError) throw new HttpError(400, "bad_archive", err.message);
    if ((err as NodeJS.ErrnoException).code === "Z_DATA_ERROR") throw new HttpError(400, "bad_archive", "the body isn't a gzipped tar");
    throw err;
  }
}

function nonNegative(raw: string | null, name: string): number {
  if (raw === null || raw === "") return 0;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new HttpError(400, "bad_request", `${name} must be a non-negative number`);
  return n;
}

function streamEvents(req: IncomingMessage, res: ServerResponse, url: URL, deps: Deps): void {
  const after = Math.floor(nonNegative(url.searchParams.get("after"), "after"));
  const wait = Math.min(nonNegative(url.searchParams.get("wait"), "wait"), deps.config.maxWaitSec);
  res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
  for (const line of deps.events.linesAfter(after)) res.write(line + "\n");
  if (wait === 0) {
    res.end();
    return;
  }
  const unsubscribe = deps.events.subscribe((event, line) => {
    if (event.seq > after) res.write(line + "\n");
  });
  const done = () => {
    clearTimeout(timer);
    unsubscribe();
    if (!res.writableEnded) res.end();
  };
  const timer = setTimeout(done, wait * 1000);
  req.once("close", done);
}

const PROXY_MAX_TIMEOUT_MS = 15 * 60_000;
const PROXY_DEFAULT_TIMEOUT_MS = 60_000;

function forwarded(headers: IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (typeof v !== "string") continue;
    if (k === "content-type" || k === "accept" || (k.startsWith("bree-") && k !== "bree-proxy-timeout-ms")) out[k] = v;
  }
  return out;
}

async function readBody(stream: AsyncIterable<Buffer>, limit: number, tooLarge: () => Error): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > limit) throw tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * `/v1/proxy/<port>/<path>`: one HTTP request to a service in the sandbox, on
 * localhost. The core reaches a sandbox only through its runner, and only a
 * port a service declared.
 */
async function proxy(req: IncomingMessage, res: ServerResponse, url: URL, deps: Deps): Promise<void> {
  const m = /^\/v1\/proxy\/(\d{1,5})(\/.*)?$/.exec(url.pathname);
  if (!m) throw new HttpError(404, "not_found", url.pathname);
  const port = Number(m[1]);
  const rawTimeout = req.headers["bree-proxy-timeout-ms"];
  const timeoutMs = rawTimeout === undefined ? PROXY_DEFAULT_TIMEOUT_MS : Number(rawTimeout);
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > PROXY_MAX_TIMEOUT_MS) {
    throw new HttpError(400, "bad_request", `bree-proxy-timeout-ms must be 1 to ${PROXY_MAX_TIMEOUT_MS}`);
  }
  const limit = deps.config.maxBodyBytes;
  const body = await readBody(req as AsyncIterable<Buffer>, limit, () => new HttpError(413, "too_large", `body exceeds ${limit} bytes`));
  const deadline = Date.now() + timeoutMs;
  const service = await deps.workload.serviceOn(port);
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new HttpError(504, "upstream_timeout", `service ${service} wasn't ready within ${timeoutMs} ms`);

  const answer = await new Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
    const upstream = httpRequest(
      { host: "127.0.0.1", port, method: req.method, path: (m[2] ?? "/") + url.search, headers: { ...forwarded(req.headers), "content-length": String(body.length) } },
      (up) => {
        readBody(up as AsyncIterable<Buffer>, limit, () => new HttpError(502, "upstream_too_large", `service ${service}'s answer exceeds ${limit} bytes`))
          .then((b) => resolve({ status: up.statusCode ?? 502, headers: up.headers, body: b }))
          .catch((err) => {
            up.destroy();
            reject(err);
          });
      },
    );
    const timer = setTimeout(() => {
      upstream.destroy();
      reject(new HttpError(504, "upstream_timeout", `service ${service} didn't answer within ${timeoutMs} ms`));
    }, remaining);
    upstream.on("close", () => clearTimeout(timer));
    upstream.on("error", (err) => reject(err instanceof HttpError ? err : new HttpError(502, "upstream_unreachable", `service ${service}: ${err.message}`)));
    upstream.end(body);
  });

  const headers: Record<string, string> = { "content-length": String(answer.body.length), "bree-proxied": service };
  for (const [k, v] of Object.entries(forwarded(answer.headers))) headers[k] = v;
  res.writeHead(answer.status, headers);
  res.end(answer.body);
}

async function route(req: IncomingMessage, res: ServerResponse, deps: Deps): Promise<void> {
  const url = new URL(req.url ?? "/", "http://runner");
  const method = req.method ?? "GET";
  const p = url.pathname;

  if (p === "/healthz") {
    if (method !== "GET") throw new HttpError(405, "method_not_allowed", "use GET");
    send(res, 200, { ok: true, wake_count: deps.runner.wake() });
    return;
  }

  let claims;
  try {
    claims = await deps.auth.verify(req.headers.authorization);
  } catch (err) {
    if (err instanceof AuthError) throw new HttpError(401, "unauthorized", err.message);
    throw err;
  }
  deps.fence.check(claims.epoch);

  if (p === "/v1/info" && method === "GET") {
    send(res, 200, deps.runner.info());
  } else if (p === "/v1/session" && method === "PUT") {
    send(res, 200, await deps.runner.configureSession(await readJson(req, deps.config.maxBodyBytes)));
  } else if (p === "/v1/session/archive" && method === "GET") {
    sendArchive(res, deps.runner.exportSession());
  } else if (p === "/v1/session/archive" && method === "PUT") {
    const q = url.searchParams;
    send(res, 200, await receiveArchive(() => deps.runner.importSession(req, q.get("harness"), q.get("cwd"))));
  } else if (p === "/v1/files/archive" && method === "POST") {
    const a = await archive(deps.config.workspace, parseArchiveRequest(await readJson(req, deps.config.maxBodyBytes)));
    sendArchive(res, a.stream, a.repository ? { "bree-repository": a.repository } : {});
  } else if (p === "/v1/files" && method === "PUT") {
    send(res, 200, await receiveArchive(() => unpack(deps.config.workspace, req, deps.config.maxArchiveBytes)));
  } else if (p === "/v1/acp" && method === "POST") {
    const r = await deps.runner.send(await readJson(req, deps.config.maxBodyBytes));
    send(res, r.status, r.body);
  } else if (p === "/v1/log" && method === "GET") {
    streamEvents(req, res, url, deps);
  } else if (p === "/v1/git" && method === "PUT") {
    send(res, 200, deps.runner.setGit(await readJson(req, deps.config.maxBodyBytes)));
  } else if (p === "/v1/services" && method === "POST") {
    send(res, 200, await deps.workload.startServices(await readJson(req, deps.config.maxBodyBytes)));
  } else if (p === "/v1/services" && method === "GET") {
    send(res, 200, deps.workload.status());
  } else if (p === "/v1/exec" && method === "POST") {
    send(res, 200, await deps.workload.exec(await readJson(req, deps.config.maxBodyBytes)));
  } else if (p.startsWith("/v1/proxy/")) {
    await proxy(req, res, url, deps);
  } else if (p.startsWith("/v1/exec/") && method === "GET") {
    let id;
    try {
      id = decodeURIComponent(p.slice("/v1/exec/".length));
    } catch {
      throw new HttpError(400, "bad_request", "the exec id is not valid percent-encoding");
    }
    send(res, 200, deps.workload.execStatus(id));
  } else {
    throw new HttpError(404, "not_found", `${method} ${p}`);
  }
}

export function createRunnerServer(deps: Deps): Server {
  return createServer((req, res) => {
    route(req, res, deps).catch((err: unknown) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (err instanceof HttpError) {
        send(res, err.status, { error: err.code, message: err.message, ...err.extra });
        return;
      }
      log("error", "request failed", { path: req.url, error: (err as Error).stack });
      send(res, 500, { error: "internal", message: (err as Error).message });
    });
  });
}
