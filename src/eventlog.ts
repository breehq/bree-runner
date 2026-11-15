import { closeSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import path from "node:path";

export type EventType =
  | "turn_started"
  | "acp_update"
  | "permission_request"
  | "permission_resolved"
  | "turn_completed"
  | "turn_failed"
  | "harness_restarted"
  | "wake";

export type RunnerEvent = {
  seq: number;
  at: string;
  type: EventType;
  turn_id?: string;
  [key: string]: unknown;
};

type Listener = (event: RunnerEvent, line: string) => void;

/** Append-only NDJSON log. Events are held in memory and written through to disk. */
export class EventLog {
  private readonly fd: number;
  private readonly lines: string[] = [];
  private readonly events: RunnerEvent[] = [];
  private readonly listeners = new Set<Listener>();

  constructor(stateDir: string) {
    mkdirSync(stateDir, { recursive: true });
    const file = path.join(stateDir, "events.ndjson");
    let raw = "";
    try {
      raw = readFileSync(file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    // A crash mid-write can leave a torn last line; drop it.
    const complete = raw.lastIndexOf("\n") + 1;
    for (const line of raw.slice(0, complete).split("\n")) {
      if (!line) continue;
      this.lines.push(line);
      this.events.push(JSON.parse(line) as RunnerEvent);
    }
    this.fd = openSync(file, "a+");
    if (complete < Buffer.byteLength(raw)) {
      ftruncateSync(this.fd, Buffer.byteLength(raw.slice(0, complete)));
      fsyncSync(this.fd);
    }
  }

  get lastSeq(): number {
    return this.events.at(-1)?.seq ?? 0;
  }

  all(): readonly RunnerEvent[] {
    return this.events;
  }

  append(type: EventType, fields: Record<string, unknown> = {}, opts: { sync?: boolean } = {}): RunnerEvent {
    const event: RunnerEvent = { seq: this.lastSeq + 1, at: new Date().toISOString(), type, ...fields };
    const line = JSON.stringify(event);
    writeSync(this.fd, line + "\n");
    if (opts.sync ?? true) fsyncSync(this.fd);
    this.lines.push(line);
    this.events.push(event);
    for (const listener of this.listeners) listener(event, line);
    return event;
  }

  /** Lines with seq > after. Seqs are dense from 1, so seq n sits at index n-1. */
  linesAfter(after: number): string[] {
    return this.lines.slice(Math.max(0, after));
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  close(): void {
    closeSync(this.fd);
  }
}
