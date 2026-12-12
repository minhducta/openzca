// `zca msg since` end to end with the fake zca-js: same result as GET /msg/since, and the process exits.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import test from "node:test";
import { makeHome, runCli } from "./helpers/cli-harness.js";
import { baseFixture, ME } from "./helpers/fake-fixture.js";

test("msg since -j prints the listen-shaped messages and exits", async () => {
  const home = await makeHome(["t"]);
  try {
    const now = Date.now();
    const fixture = {
      ...baseFixture,
      oldMessages: {
        user: [
          { threadId: "200", type: 0, data: { msgId: "9002", cliMsgId: "9102", uidFrom: "0", idTo: "200", ts: String(now - 1_000), msgType: "webchat", content: "mine" } },
        ],
        group: [
          { threadId: "300", type: 1, data: { msgId: "9003", cliMsgId: "9103", uidFrom: "201", idTo: "300", dName: "B", ts: String(now - 3_000), msgType: "webchat", content: "group hi" } },
        ],
      },
    };
    const run = await runCli(["msg", "since", String(now - 60_000), "-j"], { home, fixture, timeoutMs: 30_000 });
    assert.equal(run.status, 0, run.stderr);
    const result = JSON.parse(run.stdout);
    assert.deepEqual(result.messages.map((message: any) => [message.msgId, message.senderId]), [
      ["9003", "201"],
      ["9002", ME],
    ]);
    assert.equal(result.complete, true);
    const methods = run.calls.map((call) => call.method);
    assert.equal(methods.filter((method) => method === "listener.start").length, 1);
    assert.equal(methods.filter((method) => method === "listener.stop").length, 1);

    const bad = await runCli(["msg", "since", "yesterday"], { home, fixture });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /ts must be a Unix time in milliseconds/);
    assert.ok(!bad.calls.some((call) => call.method === "listener.start"));
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});
