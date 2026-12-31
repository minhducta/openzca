// Command 551 on the WebSocket: ignored as with zca-js 2.2.0, only counted. Real listener, local stub socket.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createZaloClient } from "../src/lib/client.js";
import { makeHome, runCli } from "./helpers/cli-harness.js";
import { createStubSocket, createStubZalo } from "./helpers/stub-zalo.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

test("551 emits nothing and is counted; 501 still arrives", async () => {
  const socket = await createStubSocket();
  globalThis.fetch = createStubZalo({ wsUrl: socket.url }).fetch;
  try {
    const cookie = [{ key: "zpw_sek", value: "fake", domain: "chat.zalo.me", path: "/" }];
    const api = await createZaloClient().login({ imei: "i", userAgent: "a", cookie } as never);
    const seen: string[] = [];
    const errors: unknown[] = [];
    api.listener.on("error", (error) => errors.push(error));
    const arrived = new Promise<void>((resolve) =>
      api.listener.on("message", (message) => {
        seen.push(message.data.msgId);
        resolve();
      }),
    );
    await new Promise<void>((resolve) => {
      api.listener.once("cipher_key", () => resolve());
      api.listener.start();
    });
    const message = (msgId: string) => ({ msgs: [{ msgId, uidFrom: "2", idTo: "0", content: "x", ts: "1" }] });
    socket.push(551, 0, message("from-551"));
    socket.push(551, 0, message("from-551-again"));
    socket.push(501, 0, message("from-501"));
    await arrived;
    assert.deepEqual(seen, ["from-501"]);
    assert.equal(api.listener.ignored551Count, 2);
    assert.deepEqual(errors, []);
    api.listener.stop();
  } finally {
    await socket.close();
  }
});

test("listen prints the count, and only when there is one", async () => {
  for (const [ignored551Count, expected] of [[3, true], [0, false]] as const) {
    const home = await makeHome();
    const run = await runCli(["listen", "--raw", "--keep-alive", "--no-db"], {
      home,
      fixture: { ignored551Count },
      env: { OPENZCA_LISTEN_RECYCLE_MS: "300" },
    });
    assert.equal(run.status, 75);
    assert.equal(run.stderr.includes("Zalo command 551 ignored: 3 frame(s)\n"), expected);
    assert.equal(run.stderr.includes("551"), expected);
  }
});

test("a bad version variable stops every command with a clear error", async () => {
  const home = await makeHome();
  for (const [name, value] of [
    ["OPENZCA_ZALO_API_VERSION", "6.85"],
    ["OPENZCA_ZALO_API_TYPE", "-1"],
  ] as const) {
    const run = await runCli(["serve", "--port", "0", "--no-auth"], { home, env: { [name]: value } });
    assert.equal(run.status, 1);
    assert.equal(run.stderr, `Error: ${name} must be a positive integer of at most 6 digits, got "${value}"\n`);
  }
  const empty = await runCli(["me", "id"], { home, env: { OPENZCA_ZALO_API_VERSION: "" } });
  assert.equal(empty.status, 0);
});
