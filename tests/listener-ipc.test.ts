// listen.sock protocol 2 (hello, upload with caption, upload_attachment, old_messages sessions) and the
// transient owner lock that `listen` waits for.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const home = await fs.mkdtemp(path.join(os.tmpdir(), "openzca-ipc-test-"));
const fixturePath = path.join(home, "fixture.json");
const logPath = path.join(home, "calls.jsonl");
process.env.OPENZCA_HOME = home;
process.env.OPENZCA_FAKE_API = fixturePath;
process.env.OPENZCA_FAKE_LOG = logPath;
await fs.writeFile(
  fixturePath,
  JSON.stringify({
    responses: {
      sendMessage: { message: { msgId: 9 } },
      uploadAttachment: [{ fileType: "others", fileUrl: "https://example.test/f", fileId: "1" }],
    },
    oldMessages: {
      user: [
        { threadId: "200", type: 0, data: { msgId: "1", cliMsgId: "11", uidFrom: "200", ts: "1767225600000", msgType: "webchat", content: "a" } },
      ],
    },
  }),
);

const { Zalo } = await import("./fixtures/fake-zca/fake-zca-js.mjs");
const { ThreadType } = await import("zca-js");
const ipc = await import("../src/lib/listener-ipc.js");
const client = await import("../src/lib/listener-ipc-client.js");
const history = await import("../src/lib/history.js");
const store = await import("../src/lib/store.js");

async function readCalls(): Promise<Array<{ method: string; args: unknown[] }>> {
  try {
    return (await fs.readFile(logPath, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

test.after(async () => {
  await fs.rm(home, { recursive: true, force: true });
});

test("listen.sock protocol 2", async (t) => {
  await store.ensureProfile("p1");
  const api = await new Zalo().login({});
  const server = await ipc.startListenerIpcServer(api, "p1", "session-1");
  assert.ok(server);
  t.after(() => server!.close());

  await t.test("hello reports protocol and capabilities", async () => {
    const info = await client.getListenerIpcInfo("p1");
    assert.equal(info.available, true);
    assert.ok(info.available && info.protocol === 2);
    assert.ok(client.hasListenerCapability(info, "old_messages"));
    assert.ok(client.hasListenerCapability(info, "upload_attachment"));
  });

  await t.test("socket is private to the user", async () => {
    const stat = await fs.stat(ipc.getListenIpcSocketPath("p1"));
    assert.equal(stat.mode & 0o077, 0);
  });

  await t.test("upload carries the caption", async () => {
    const result = await ipc.tryUploadViaListenerIpc("p1", "200", ThreadType.User, ["/tmp/x.txt"], undefined, {
      message: "caption",
    });
    assert.equal(result.handled, true);
    const calls = await readCalls();
    const send = calls.filter((call) => call.method === "sendMessage").at(-1);
    assert.deepEqual(send?.args[0], { msg: "caption", attachments: ["/tmp/x.txt"] });
  });

  await t.test("upload_attachment runs api.uploadAttachment in the listener", async () => {
    const response = await client.uploadAttachmentViaListenerIpc({
      profile: "p1",
      files: ["/tmp/v.aac"],
      threadId: "200",
      threadType: ThreadType.User,
    });
    assert.deepEqual(response, [{ fileType: "others", fileUrl: "https://example.test/f", fileId: "1" }]);
  });

  await t.test("old_messages session feeds a history crawl", async () => {
    const listener = new client.IpcOldMessagesListener("p1");
    const messages = await history.fetchRecentUserMessagesViaListener(api, "200", 5, listener.asListener());
    assert.equal(messages.length, 1);
    assert.equal(messages[0].data.msgId, "1");
    const calls = await readCalls();
    // The crawl asked for pages through the listener and never started a second WebSocket.
    assert.ok(calls.some((call) => call.method === "listener.requestOldMessages"));
    assert.ok(!calls.some((call) => call.method === "listener.start"));
  });

  await t.test("profile mismatch is refused", async () => {
    const result = await client.sendListenerIpcRequest("p1", { kind: "hello", requestId: "x", profile: "other" });
    assert.ok(result.connected);
    assert.equal(result.connected && result.response.ok, false);
  });
});

test("hello against a protocol 1 listener means upload only", async (t) => {
  await store.ensureProfile("old");
  const socketPath = ipc.getListenIpcSocketPath("old");
  const server = net.createServer((socket) => {
    socket.setEncoding("utf8");
    socket.once("data", (line) => {
      const request = JSON.parse(String(line));
      socket.end(
        `${JSON.stringify({ kind: "upload_result", requestId: request.requestId, ok: false, error: "Unsupported IPC request kind." })}\n`,
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const info = await client.getListenerIpcInfo("old");
  assert.deepEqual(info, { available: true, protocol: 1, capabilities: ["upload"] });
  assert.equal(client.hasListenerCapability(info, "old_messages"), false);
});

test("no listener: hello says unavailable", async () => {
  await store.ensureProfile("none");
  const info = await client.getListenerIpcInfo("none");
  assert.equal(info.available, false);
});

function spawnSleeper(): Promise<{ pid: number; kill: () => void }> {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  return new Promise((resolve) => {
    child.once("spawn", () => resolve({ pid: child.pid!, kill: () => child.kill("SIGKILL") }));
  });
}

test("listen waits for a transient owner, not for a permanent one", async (t) => {
  await store.ensureProfile("lock");
  const lockPath = ipc.getListenerOwnerLockPath("lock");
  const sleeper = await spawnSleeper();
  t.after(() => sleeper.kill());

  await fs.writeFile(
    lockPath,
    JSON.stringify({ pid: sleeper.pid, profile: "lock", startedAt: "x", transient: true, owner: "serve" }),
  );
  setTimeout(() => {
    void fs.rm(lockPath, { force: true });
  }, 400);
  const started = Date.now();
  const handle = await ipc.acquireListenerOwnerLock("lock", "s1", undefined, { waitForTransientMs: 5_000 });
  assert.ok(Date.now() - started >= 300, "waited for the transient owner");
  const record = JSON.parse(await fs.readFile(lockPath, "utf8"));
  assert.equal(record.pid, process.pid);
  assert.equal(record.transient, undefined);
  await handle.release();

  await fs.writeFile(lockPath, JSON.stringify({ pid: sleeper.pid, profile: "lock", startedAt: "x" }));
  await assert.rejects(
    ipc.acquireListenerOwnerLock("lock", "s2", undefined, { waitForTransientMs: 5_000 }),
    /already owns profile/,
  );

  await fs.writeFile(
    lockPath,
    JSON.stringify({ pid: sleeper.pid, profile: "lock", startedAt: "x", transient: true, owner: "serve" }),
  );
  await assert.rejects(
    ipc.acquireListenerOwnerLock("lock", "s3", undefined, { waitForTransientMs: 100 }),
    /already owns profile/,
  );
  await fs.rm(lockPath, { force: true });
});
