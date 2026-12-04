import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

// Regression: the DB worker is unref'd so idle connections never keep the CLI
// alive. A command whose last pending work is a DB request (e.g. `db sync ... --json`
// awaiting closeDb() before printing) used to exit with code 0 and print nothing,
// because Node saw an empty event loop while the worker reply was still pending.
test("process stays alive until DB requests and close finish", { concurrency: false }, async (t) => {
  const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "openzca-db-keepalive-"));
  t.after(async () => {
    await fs.rm(tempHome, { recursive: true, force: true });
  });
  const dbUrl = pathToFileURL(path.join(process.cwd(), "src/lib/db.ts")).href;
  const script = `
    const db = await import(${JSON.stringify(dbUrl)});
    const profile = "keepalive";
    await db.enableDb(profile);
    async function run() {
      try {
        const rows = await db.listRecentMessages({ profile, threadId: "1", threadType: "user", count: 5 });
        return { rows: rows.length };
      } finally {
        await db.closeDb(profile);
      }
    }
    // Like the CLI (program.parseAsync without top-level await): nothing else holds the loop.
    run().then((r) => console.log(JSON.stringify(r)));
  `;
  const tsx = path.join(process.cwd(), "node_modules", ".bin", "tsx");
  const res = spawnSync(tsx, ["--eval", script, "--input-type=module"], {
    env: { ...process.env, OPENZCA_HOME: tempHome },
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /\{"rows":0\}/, `stdout was ${JSON.stringify(res.stdout)}; stderr: ${res.stderr}`);
});
