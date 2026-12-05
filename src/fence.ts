import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import path from "node:path";
import { isEpoch } from "./auth.js";
import { HttpError } from "./runner.js";

/**
 * The highest owner epoch the core has presented (ADR 0028). A request with a
 * lower one comes from a deposed owner and is refused; one without an epoch
 * comes from a core that doesn't fence, and passes.
 */
export class Fence {
  private readonly file: string;
  private highest: number | null = null;

  constructor(private readonly stateDir: string) {
    this.file = path.join(stateDir, "epoch.json");
    try {
      const { epoch } = JSON.parse(readFileSync(this.file, "utf8")) as { epoch: unknown };
      if (!isEpoch(epoch)) throw new Error(`${this.file} holds no epoch`);
      this.highest = epoch;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }

  get epoch(): number | null {
    return this.highest;
  }

  check(epoch: number | undefined): void {
    if (epoch === undefined) return;
    if (this.highest !== null && epoch < this.highest) {
      throw new HttpError(409, "stale_owner", `epoch ${epoch} is older than ${this.highest}`, { epoch: this.highest });
    }
    if (this.highest === null || epoch > this.highest) this.persist(epoch);
  }

  private persist(epoch: number): void {
    mkdirSync(this.stateDir, { recursive: true });
    const tmp = `${this.file}.tmp`;
    const fd = openSync(tmp, "w");
    writeSync(fd, JSON.stringify({ epoch }));
    fsyncSync(fd);
    closeSync(fd);
    renameSync(tmp, this.file);
    const dir = openSync(this.stateDir, "r");
    fsyncSync(dir);
    closeSync(dir);
    this.highest = epoch;
  }
}
