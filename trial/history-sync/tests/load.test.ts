import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

test("a sync of 50 000 messages stays inside the container's 2 GiB", (t) => {
  const line = JSON.parse(execFileSync(process.execPath, ["tests/load/memory.ts"], { encoding: "utf8" }));
  t.diagnostic(JSON.stringify(line));
  assert.deepEqual([line.ok, line.messages], [true, 50_000]);
});
