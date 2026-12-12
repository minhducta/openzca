// Locks the `listen --raw` message payload (the webhook body), so refactors of the payload builder
// cannot change what agent-hub, OpenZalo and zalo-bot-hub parse. Uses the fake zca-js.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { makeHome, spawnCli } from "./helpers/cli-harness.js";
import { baseFixture } from "./helpers/fake-fixture.js";
import { LIVE_MESSAGES } from "./helpers/live-messages.js";

const SNAPSHOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "listen-output.snap.json");

test("listen --raw --self prints the locked message payloads", async () => {
  const home = await makeHome(["t"]);
  const cli = await spawnCli(["listen", "--raw", "--self", "--no-db"], {
    home,
    fixture: { ...baseFixture, liveMessages: LIVE_MESSAGES },
    env: { OPENZCA_LISTEN_ENFORCE_SINGLE_OWNER: "0", OPENZCA_LISTEN_IPC: "0", OPENZCA_LISTEN_RECYCLE_MS: "0" },
  });
  try {
    const deadline = Date.now() + 30_000;
    const lines = () => cli.stdout().split("\n").filter((line) => line.startsWith("{"));
    while (lines().length < LIVE_MESSAGES.length && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
    // listen prints in completion order (media caching delays a message); sort by time to compare.
    const payloads = lines()
      .map((line) => JSON.parse(line))
      .sort((left, right) => Number(left.ts) - Number(right.ts));
    if (process.env.UPDATE_SNAPSHOTS === "1") {
      await fs.writeFile(SNAPSHOT, `${JSON.stringify(payloads, null, 2)}\n`);
    }
    const expected = JSON.parse(await fs.readFile(SNAPSHOT, "utf8"));
    assert.deepEqual(payloads, expected);
    // Key order is part of the output too.
    assert.equal(JSON.stringify(payloads), JSON.stringify(expected));
  } finally {
    await cli.cleanup();
    await fs.rm(home, { recursive: true, force: true });
  }
});
