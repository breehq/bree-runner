import assert from "node:assert/strict";
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { EventLog } from "../src/eventlog.js";
import { tempDir } from "./helpers.js";

test("drops a torn trailing line and keeps appending", () => {
  const dir = tempDir("eventlog");
  const a = new EventLog(dir);
  a.append("wake", { wake_count: 1 });
  a.append("wake", { wake_count: 2 });
  a.close();
  appendFileSync(path.join(dir, "events.ndjson"), '{"seq":3,"ty');

  const b = new EventLog(dir);
  assert.equal(b.lastSeq, 2);
  b.append("wake", { wake_count: 3 });
  assert.deepEqual(b.linesAfter(1).map((l) => JSON.parse(l).seq), [2, 3]);
  b.close();
  const lines = readFileSync(path.join(dir, "events.ndjson"), "utf8").trim().split("\n");
  assert.deepEqual(lines.map((l) => JSON.parse(l).seq), [1, 2, 3]);
});
