// The history preview end to end: `zca serve` in this process, a real `zca listen` child with a fake zca-js and a fake
// phone, and listen.sock between them. Never talks to Zalo.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { makeHome, spawnCli, type FakeFixture } from "./helpers/cli-harness.js";
import { baseFixture } from "./helpers/fake-fixture.js";
import type { PhoneConversation } from "./helpers/fake-phone.js";

const PROFILES = Array.from({ length: 12 }, (_, i) => `p${i}`);
const home = await makeHome(PROFILES);
process.env.OPENZCA_HOME = home;
process.env.OPENZCA_SEND_RETRY_COUNT = "0";

const { createServeApp } = await import("../src/lib/serve/server.js");
const { __createFakeApi } = await import("./fixtures/fake-zca/fake-zca-js.mjs");
const { hashText } = await import("../src/lib/history-sync/text.js");
const ipc = await import("../src/lib/listener-ipc.js");
const { ThreadType } = await import("zca-js");
type ServeDeps = Parameters<typeof createServeApp>[1];

const TOKEN = "test-token-0123456789abcdef";
const KEY = "5a".repeat(32);
const MARKER = "MARKER-do-not-leak";
const DAY = 24 * 3_600_000;
const NOW = Date.now();
const talk = (id: string, count = 2): PhoneConversation => ({
  id,
  messages: Array.from({ length: count }, (_, i) => ({
    sender: i % 2 ? "ME" : id, clientId: 100 + i, globalId: 200 + i, type: 0, ts: NOW - DAY + i, content: `${MARKER} ${i}`,
  })),
});
const REQUEST = { fromMs: NOW - 30 * DAY, hashKey: KEY, threadIds: ["real-A"] };

test.after(() => fs.rm(home, { recursive: true, force: true }));

let nextProfile = 0;

type Setup = {
  phone?: FakeFixture["phone"];
  env?: NodeJS.ProcessEnv;
  args?: string[];
  times?: ServeDeps["historyPreview"];
};

async function setup(t: TestContext, options: Setup = {}) {
  const profile = PROFILES[nextProfile++]!;
  const callLog = path.join(home, `calls-${profile}.jsonl`);
  const fixture = { ...baseFixture, phone: { conversations: [talk("A"), talk("UNWANTED")], ...options.phone } };
  const listen = await spawnCli(["--profile", profile, "listen", "--raw", "--no-db", ...(options.args ?? [])], {
    home,
    fixture,
    env: { OPENZCA_LISTEN_RECYCLE_MS: "0", OPENZCA_FAKE_LOG: callLog, ZCA_JS_SYNC_DEBUG: "1", ...options.env },
  });
  t.after(() => listen.cleanup());
  const log: string[] = [];
  const app = createServeApp(
    {
      host: "127.0.0.1", port: 0, tokens: [{ name: "main", hash: crypto.createHash("sha256").update(TOKEN).digest() }],
      noAuth: false, bodyLimit: 1024 * 1024, uploadLimit: 1024, requestTimeoutMs: 10_000, writeIntervalMs: 0, queueMax: 10,
      readConcurrency: 4, jobTtlMs: 60_000, loginTimeoutMs: 5_000, shutdownTimeoutMs: 3_000, allowPrivateUrls: false,
    },
    { version: "test", log: (line) => log.push(line), apiFactory: async () => __createFakeApi(baseFixture), historyPreview: options.times },
  );
  const base = `http://${await app.listen()}`;
  t.after(() => app.close());
  const replies: string[] = [];
  const call = async (method: string, url: string, json?: unknown, token = TOKEN) => {
    const response = await fetch(`${base}/v1/profiles/${profile}${url}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(json ? { "Content-Type": "application/json" } : {}) },
      body: json ? JSON.stringify(json) : undefined,
    });
    const text = await response.text();
    replies.push(text);
    return { status: response.status, headers: response.headers, body: JSON.parse(text) };
  };
  await until(async () => listen.stdout().includes("Connected to Zalo websocket."));
  const phoneCalls = async (cmd: number) =>
    (await fs.readFile(callLog, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line))
      .filter((c) => c.method === "listener.sendRequest" && c.args[0] === cmd).map((c) => c.args[1]);
  const finished = async (jobId: string) => {
    for (;;) {
      const { status, body } = await call("GET", `/jobs/${jobId}`);
      assert.equal(status, 200);
      if (["done", "failed", "cancelled"].includes(body.status)) return body;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };
  return { profile, listen, app, log, replies, call, phoneCalls, finished };
}

async function until(check: () => Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test("a preview: references of the wanted conversation, in pages, and no text anywhere", async (t) => {
  const debugFile = path.join(home, "debug.log");
  const s = await setup(t, {
    phone: { conversations: [talk("A", 2_300), talk("UNWANTED")], script: ["ask"] },
    env: { OPENZCA_DEBUG: "1", OPENZCA_DEBUG_FILE: debugFile },
  });
  const started = await s.call("POST", "/history/preview", REQUEST);
  assert.equal(started.status, 202);
  assert.deepEqual([started.body.kind, started.body.status], ["history-preview", "running"]);
  const job = await s.finished(started.body.jobId);
  assert.deepEqual([job.status, job.result], ["done", { messages: 2_300 }]);
  const { listedAt, ...history } = job.history;
  assert.ok(listedAt >= NOW);
  assert.deepEqual(history, {
    phase: "fetching", device: "active", decoderSha256: "fake-decoder-sha256", listed: 2, unresolved: 0, messages: 2_300,
    unknownSenders: 0, items: 2_300, conversations: [{ threadId: "real-A", chat: "direct", messages: 2_300, errors: [] }],
  });

  const items: any[] = [];
  let page: any = { next: 0, done: false };
  let pages = 0;
  while (!page.done) {
    page = (await s.call("GET", `/jobs/${job.jobId}/items?after=${page.next}`)).body;
    items.push(...page.items);
    pages += 1;
  }
  assert.deepEqual([items.length, pages, page.next], [2_300, 3, 2_300]);
  assert.deepEqual(items[1], {
    threadId: "real-A", chat: "direct", msgId: "201", cliMsgId: "101", ts: NOW - DAY + 1, type: "text", recalled: false,
    textHash: hashText(`${MARKER} 1`, Buffer.from(KEY, "hex")), photoUrl: null, direction: "out",
  });

  const asked = (await s.phoneCalls(590)).map(({ req }) => req.queries.map((q: { partition: string }) => q.partition));
  assert.deepEqual(asked, [[""], ["oneone/A"]]);

  s.listen.child.kill("SIGTERM");
  await s.listen.exited;
  const debug = await fs.readFile(debugFile, "utf8");
  assert.ok(debug.length > 0);
  const written = await Promise.all(
    (await fs.readdir(home, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => fs.readFile(path.join(entry.parentPath, entry.name), "utf8")),
  );
  for (const text of [...s.replies, ...s.log, s.listen.stdout(), s.listen.stderr(), ...written]) {
    for (const secret of [MARKER, KEY, "UNWANTED"]) assert.ok(!text.includes(secret), `leaks ${secret}: ${text.slice(0, 200)}`);
  }
  for (const text of [...s.log, s.listen.stdout(), s.listen.stderr(), debug]) assert.ok(!text.includes("real-A"));
});

test("refusals: fields, methods, other jobs, no listener, an old listener", async (t) => {
  const s = await setup(t, { phone: { delayMs: 600 } });
  for (const bad of [
    { ...REQUEST, threadIds: undefined }, { ...REQUEST, threadIds: [] }, { ...REQUEST, hashKey: "x" },
    { ...REQUEST, fromMs: NOW - 100 * DAY }, { ...REQUEST, extra: 1 },
  ]) {
    assert.equal((await s.call("POST", "/history/preview", bad)).status, 400);
  }
  assert.equal((await s.call("GET", "/history/preview")).status, 405);
  assert.equal((await s.call("POST", "/history/preview", REQUEST, "wrong")).status, 401);
  assert.equal((await s.phoneCalls(590)).length, 0);

  const [first, second] = await Promise.all([1, 2].map(() => s.call("POST", "/history/preview", REQUEST)));
  assert.deepEqual([first!.status, second!.status].sort(), [202, 409]);
  const [winner, loser] = first!.status === 202 ? [first!, second!] : [second!, first!];
  assert.equal(loser.headers.get("x-openzca-job"), winner.body.jobId);
  const url = `/jobs/${winner.body.jobId}`;
  assert.equal((await s.call("GET", `${url}/items?after=-1`)).status, 400);
  assert.equal((await s.call("GET", `${url}/items?before=1`)).status, 400);
  assert.equal((await s.call("POST", `${url}/items`, {})).status, 405);
  assert.equal((await s.call("GET", `/jobs/${crypto.randomUUID()}/items`)).status, 404);
  assert.deepEqual((await s.call("GET", `${url}/items`)).body, { items: [], next: 0, done: false });

  // Another server on the same profile: the listener itself says no.
  const other = await import("../src/lib/listener-ipc-client.js");
  const noop = () => undefined;
  const handlers = { onStarted: noop, onState: noop, onConversations: noop, onItems: noop };
  await assert.rejects(other.runHistorySyncViaListenerIpc(s.profile, REQUEST, handlers, new AbortController().signal), { code: "busy" });

  assert.equal((await s.finished(winner.body.jobId)).status, "done");
  s.listen.child.kill("SIGTERM");
  await s.listen.exited;
  assert.equal((await s.call("POST", "/history/preview", REQUEST)).status, 503);

  const net = await import("node:net");
  const old = net.createServer((socket) =>
    socket.once("data", () => socket.end(`${JSON.stringify({ kind: "hello_result", ok: true, protocol: 2, capabilities: ["upload"] })}\n`)),
  );
  await new Promise<void>((resolve) => old.listen(ipc.getListenIpcSocketPath(s.profile), resolve));
  t.after(() => old.close());
  const refused = await s.call("POST", "/history/preview", REQUEST);
  assert.equal(refused.status, 503);
  assert.match(refused.body.error.message, /Restart it/);
});

test("sending, uploading and receiving go on during a preview", async (t) => {
  const live = { msgId: "9001", cliMsgId: "9002", uidFrom: "777", idTo: "0", content: "live one", ts: String(NOW), msgType: "webchat" };
  const s = await setup(t, { phone: { delayMs: 1_500, live } });
  const { body: job } = await s.call("POST", "/history/preview", REQUEST);
  await until(async () => (await s.phoneCalls(590)).length === 1);
  assert.equal((await s.call("POST", "/msg/send", { threadId: "200", message: "hi" })).status, 200);
  const upload = await ipc.tryUploadViaListenerIpc(s.profile, "200", ThreadType.User, ["/tmp/x.txt"]);
  assert.equal(upload.handled, true);
  await until(async () => s.listen.stdout().includes("live one"));
  assert.equal((await s.call("GET", `/jobs/${job.jobId}`)).body.status, "running");
  assert.equal((await s.finished(job.jobId)).status, "done");
});

test("DELETE stops the job, tells the phone and drops the references", async (t) => {
  const s = await setup(t, { phone: { script: ["ask_and_wait"] } });
  const { body: job } = await s.call("POST", "/history/preview", REQUEST);
  await until(async () => (await s.call("GET", `/jobs/${job.jobId}`)).body.history.device === "waiting_confirm");
  assert.equal((await s.call("DELETE", `/jobs/${job.jobId}`)).status, 202);
  const ended = await s.finished(job.jobId);
  assert.deepEqual([ended.status, ended.error.code], ["cancelled", "cancelled"]);
  assert.equal((await s.phoneCalls(591)).length, 1);
  assert.equal((await s.call("GET", `/jobs/${job.jobId}/items`)).status, 409);

  // The next one can start at once; a finished job is gone after DELETE.
  const { body: next } = await s.call("POST", "/history/preview", REQUEST);
  assert.equal((await s.finished(next.jobId)).status, "done");
  assert.equal((await s.call("DELETE", `/jobs/${next.jobId}`)).status, 202);
  assert.equal((await s.call("GET", `/jobs/${next.jobId}`)).status, 404);
});

test("a job nobody asks about stops by itself; a finished one is forgotten", async (t) => {
  const s = await setup(t, { phone: { script: ["ask_and_wait"] }, times: { idleMs: 400, keepMs: 300 } });
  const { body: job } = await s.call("POST", "/history/preview", REQUEST);
  // Asking keeps it alive for longer than the limit…
  for (let i = 0; i < 6; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal((await s.call("GET", `/jobs/${job.jobId}`)).body.status, "running");
  }
  // …and then it ends, which only the listener sees.
  await until(async () => (await s.phoneCalls(591)).length === 1);
  const ended = await s.finished(job.jobId);
  assert.deepEqual([ended.status, ended.error.code], ["failed", "abandoned"]);
  await until(async () => (await s.call("GET", `/jobs/${job.jobId}`)).status === 404);
});

test("what the phone and the connection do wrong is the job's error", async (t) => {
  const s = await setup(t, { phone: { script: ["refuse", "drop", "ok", "refuse", "silent"] } });
  for (const code of ["rejected", "connection", "rejected"]) {
    const { body } = await s.call("POST", "/history/preview", REQUEST);
    const job = await s.finished(body.jobId);
    assert.deepEqual([job.status, job.error.code, job.history.items], ["failed", code, 0]);
  }
  const { body } = await s.call("POST", "/history/preview", REQUEST);
  await until(async () => (await s.phoneCalls(590)).length === 5);
  s.listen.child.kill("SIGKILL");
  assert.equal((await s.finished(body.jobId)).error.code, "listener_gone");
});

test("stopping the listener tells the phone first", async (t) => {
  const s = await setup(t, { phone: { script: ["ask_and_wait"] } });
  const { body } = await s.call("POST", "/history/preview", REQUEST);
  await until(async () => (await s.phoneCalls(590)).length === 1);
  s.listen.child.kill("SIGTERM");
  assert.equal((await s.finished(body.jobId)).error.code, "listener_gone");
  assert.equal((await s.listen.exited).status, 143);
  assert.equal((await s.phoneCalls(591)).length, 1);
});

test("the planned restart waits for a running preview", async (t) => {
  const s = await setup(t, { phone: { delayMs: 1_500 }, args: ["--keep-alive"], env: { OPENZCA_LISTEN_RECYCLE_MS: "1500" } });
  const { body } = await s.call("POST", "/history/preview", REQUEST);
  await s.listen.waitForStderr(/recycle waits for a history sync, at most 1200000ms/);
  assert.equal((await s.finished(body.jobId)).status, "done");
  assert.equal((await s.listen.exited).status, 75);
});

test("…but not for ever", async (t) => {
  const s = await setup(t, {
    phone: { script: ["ask_and_wait"] },
    args: ["--keep-alive"],
    env: { OPENZCA_LISTEN_RECYCLE_MS: "1500", OPENZCA_LISTEN_RECYCLE_SYNC_WAIT_MS: "300" },
  });
  const { body } = await s.call("POST", "/history/preview", REQUEST);
  assert.equal((await s.finished(body.jobId)).error.code, "listener_restart");
  assert.equal((await s.listen.exited).status, 75);
  assert.equal((await s.phoneCalls(591)).length, 1);
});
