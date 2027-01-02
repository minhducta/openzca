// HTTP API of `zca serve`, run in-process on a random port with a fake zca-js API and a temporary
// OPENZCA_HOME. Never talks to Zalo.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { makeHome, runCli, type FakeFixture } from "./helpers/cli-harness.js";
import { baseFixture, ME } from "./helpers/fake-fixture.js";

const home = await makeHome(["t", "u", "other", "lsn", "old", "lease"]);
await fs.mkdir(path.join(home, "profiles", "nocreds"), { recursive: true });
{
  const profilesPath = path.join(home, "profiles.json");
  const db = JSON.parse(await fs.readFile(profilesPath, "utf8"));
  db.profiles.nocreds = { createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };
  await fs.writeFile(profilesPath, JSON.stringify(db));
}
process.env.OPENZCA_HOME = home;
process.env.OPENZCA_SEND_RETRY_COUNT = "0";
process.env.OPENZCA_UPLOAD_TIMEOUT_MS = "5000";
process.env.TZ = "UTC";

const { createServeApp } = await import("../src/lib/serve/server.js");
const { ZaloApiError, ThreadType } = await import("zca-js");
const { __createFakeApi } = await import("./fixtures/fake-zca/fake-zca-js.mjs");
const ipc = await import("../src/lib/listener-ipc.js");
const store = await import("../src/lib/store.js");
type ServeConfig = import("../src/lib/serve/config.js").ServeConfig;
type ServeApp = import("../src/lib/serve/server.js").ServeApp;

const TOKEN = "test-token-0123456789abcdef";
const SCOPED_TOKEN = "scoped-token-0123456789abcdef";
const SECRETS = ["FAKE-COOKIE-SECRET", "FAKE-IMEI-SECRET", "FAKE-SECRET-KEY"];

const sha256 = (value: string) => crypto.createHash("sha256").update(value).digest();

type Call = { profile: string; method: string; args: unknown[]; start: number; end?: number };

function fixtureWith(responses: Record<string, unknown> = {}, extra: Partial<FakeFixture> = {}): FakeFixture {
  return { ...baseFixture, ...extra, responses: { ...baseFixture.responses, ...responses } };
}

/** Fake API that records calls (with timing) in `calls`. */
function trackedApi(profile: string, fixture: FakeFixture, calls: Call[]): any {
  const api = __createFakeApi(fixture);
  return new Proxy(api, {
    get(target, prop) {
      const value = target[prop];
      if (typeof prop !== "string" || typeof value !== "function" || ["getOwnId", "getContext", "getCookie"].includes(prop)) {
        return value;
      }
      return async (...args: unknown[]) => {
        const call: Call = { profile, method: prop, args, start: Date.now() };
        calls.push(call);
        try {
          return await value(...args);
        } finally {
          call.end = Date.now();
        }
      };
    },
  });
}

function baseConfig(overrides: Partial<ServeConfig> = {}): ServeConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    tokens: [
      { name: "main", hash: sha256(TOKEN) },
      { name: "scoped", hash: sha256(SCOPED_TOKEN), profiles: ["u"] },
    ],
    noAuth: false,
    bodyLimit: 64 * 1024,
    uploadLimit: 1024 * 1024,
    requestTimeoutMs: 10_000,
    writeIntervalMs: 0,
    queueMax: 100,
    readConcurrency: 4,
    jobTtlMs: 60_000,
    loginTimeoutMs: 5_000,
    shutdownTimeoutMs: 3_000,
    allowPrivateUrls: false,
    ...overrides,
  };
}

type Started = { app: ServeApp; base: string; calls: Call[]; logins: Map<string, number>; logLines: string[] };

async function start(
  overrides: Partial<ServeConfig> = {},
  options: {
    fixture?: FakeFixture | ((profile: string, attempt: number) => FakeFixture);
    qrLogin?: Parameters<typeof createServeApp>[1]["qrLogin"];
  } = {},
): Promise<Started> {
  const calls: Call[] = [];
  const logins = new Map<string, number>();
  const logLines: string[] = [];
  const app = createServeApp(baseConfig(overrides), {
    version: "0.0.0-test",
    log: (line) => logLines.push(line),
    qrLogin: options.qrLogin,
    apiFactory: async (profile) => {
      const attempt = (logins.get(profile) ?? 0) + 1;
      logins.set(profile, attempt);
      const fixture =
        typeof options.fixture === "function" ? options.fixture(profile, attempt) : (options.fixture ?? fixtureWith());
      return trackedApi(profile, fixture, calls);
    },
  });
  const address = await app.listen();
  return { app, base: `http://${address}`, calls, logins, logLines };
}

type Reply = { status: number; headers: Headers; body: any; text: string };

async function call(
  base: string,
  method: string,
  urlPath: string,
  options: { token?: string | null; json?: unknown; body?: BodyInit; headers?: Record<string, string> } = {},
): Promise<Reply> {
  const headers: Record<string, string> = { ...options.headers };
  const token = options.token === undefined ? TOKEN : options.token;
  if (token) headers.Authorization = `Bearer ${token}`;
  let body = options.body;
  if (options.json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(options.json);
  }
  const response = await fetch(`${base}${urlPath}`, { method, headers, body });
  const text = await response.text();
  for (const secret of SECRETS) {
    assert.ok(!text.includes(secret), `response of ${method} ${urlPath} leaks ${secret}`);
  }
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  return { status: response.status, headers: response.headers, body: parsed, text };
}

async function waitJob(base: string, profile: string, jobId: string, timeoutMs = 5_000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const reply = await call(base, "GET", `/v1/profiles/${profile}/jobs/${jobId}`);
    assert.equal(reply.status, 200);
    if (["done", "failed", "cancelled"].includes(reply.body.status)) return reply.body;
    if (Date.now() > deadline) throw new Error(`job ${jobId} still ${reply.body.status}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test.after(async () => {
  await fs.rm(home, { recursive: true, force: true });
});

test("authentication and profile access", async (t) => {
  const { app, base, logLines } = await start({ profiles: ["t", "u", "nocreds", "lsn", "old", "lease"] });
  t.after(() => app.close());

  await t.test("health needs no token and says nothing else", async () => {
    const reply = await call(base, "GET", "/v1/health", { token: null });
    assert.equal(reply.status, 200);
    assert.deepEqual(reply.body, { ok: true });
  });

  await t.test("missing and wrong tokens are 401", async () => {
    const missing = await call(base, "GET", "/v1/version", { token: null });
    assert.equal(missing.status, 401);
    assert.equal(missing.body.error.code, "unauthorized");
    assert.equal(missing.headers.get("www-authenticate"), "Bearer");
    const wrong = await call(base, "GET", "/v1/version", { token: "wrong-token-0123456789" });
    assert.equal(wrong.status, 401);
    const profileCall = await call(base, "GET", "/v1/profiles/t/me/info", { token: null });
    assert.equal(profileCall.status, 401);
  });

  await t.test("the token never reaches the log", async () => {
    await call(base, "GET", "/v1/version");
    assert.ok(logLines.length > 0);
    assert.ok(logLines.every((line) => !line.includes(TOKEN)));
  });

  await t.test("version", async () => {
    const reply = await call(base, "GET", "/v1/version");
    assert.equal(reply.status, 200);
    assert.deepEqual(reply.body, { openzca: "0.0.0-test", api: 1 });
  });

  await t.test("profile list follows --profiles and the token scope", async () => {
    const all = await call(base, "GET", "/v1/profiles");
    assert.deepEqual(
      all.body.map((row: { name: string }) => row.name).sort(),
      ["lease", "lsn", "nocreds", "old", "t", "u"],
    );
    assert.ok(all.body.every((row: Record<string, unknown>) => !("cookie" in row) && !("imei" in row)));
    const t = all.body.find((row: { name: string }) => row.name === "t");
    assert.equal(t.loggedIn, true);
    assert.equal(t.session, "none");
    assert.equal(t.listener, "none");
    const scoped = await call(base, "GET", "/v1/profiles", { token: SCOPED_TOKEN });
    assert.deepEqual(scoped.body.map((row: { name: string }) => row.name), ["u"]);
  });

  await t.test("invalid, unknown, disallowed and out-of-scope profiles", async () => {
    assert.equal((await call(base, "GET", "/v1/profiles/a.b/me/id")).status, 400);
    assert.equal((await call(base, "GET", "/v1/profiles/..%2Fx/me/id")).status, 400);
    const missing = await call(base, "GET", "/v1/profiles/ghost/me/id");
    assert.equal(missing.status, 403); // not in --profiles
    const other = await call(base, "GET", "/v1/profiles/other/me/id");
    assert.equal(other.status, 403);
    assert.equal(other.body.error.code, "forbidden");
    const scoped = await call(base, "GET", "/v1/profiles/t/me/id", { token: SCOPED_TOKEN });
    assert.equal(scoped.status, 403);
    const scopedOk = await call(base, "GET", "/v1/profiles/u/me/id", { token: SCOPED_TOKEN });
    assert.equal(scopedOk.status, 200);
    assert.deepEqual(scopedOk.body, { userId: ME });
  });

  await t.test("unknown endpoints and wrong methods", async () => {
    assert.equal((await call(base, "GET", "/v1/profiles/t/nope/x")).status, 404);
    const wrongMethod = await call(base, "POST", "/v1/profiles/t/me/info", { json: {} });
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.body.error.code, "bad_request");
    assert.equal((await call(base, "GET", "/v2/anything")).status, 404);
  });
});

test("unknown profile is 404 without an allowlist; creating profiles", async (t) => {
  const { app, base } = await start({}, {});
  t.after(() => app.close());
  const missing = await call(base, "GET", "/v1/profiles/ghost/me/id");
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, "not_found");

  const created = await call(base, "POST", "/v1/profiles", { json: { name: "fresh", label: "Shop" } });
  assert.equal(created.status, 201);
  assert.deepEqual(created.body, { name: "fresh", label: "Shop" });
  assert.equal((await call(base, "POST", "/v1/profiles", { json: { name: "fresh" } })).status, 409);
  assert.equal((await call(base, "POST", "/v1/profiles", { json: { name: "bad name" } })).status, 400);
  assert.equal(
    (await call(base, "POST", "/v1/profiles", { json: { name: "x1" }, token: SCOPED_TOKEN })).status,
    403,
  );
  const labelled = await call(base, "POST", "/v1/profiles/fresh/account/label", { json: { label: "Shop 2" } });
  assert.deepEqual(labelled.body, { name: "fresh", label: "Shop 2" });
  const notLoggedIn = await call(base, "GET", "/v1/profiles/fresh/me/info");
  assert.equal(notLoggedIn.status, 409);
  assert.equal(notLoggedIn.body.error.code, "not_logged_in");
});

test("responses equal the CLI --json output", async (t) => {
  const fixture = fixtureWith();
  const { app, base, calls } = await start({}, { fixture });
  t.after(() => app.close());

  const pairs: Array<[string, string[]]> = [
    ["/v1/profiles/t/me/info", ["me", "info", "-j"]],
    ["/v1/profiles/t/me/id", []],
    ["/v1/profiles/t/group/list", ["group", "list", "-j"]],
    ["/v1/profiles/t/group/members?groupId=300", ["group", "members", "300", "-j"]],
    ["/v1/profiles/t/friend/list", ["friend", "list", "-j"]],
    ["/v1/profiles/t/friend/find?query=200", ["friend", "find", "200", "-j"]],
    ["/v1/profiles/t/friend/online", ["friend", "online", "-j"]],
    ["/v1/profiles/t/sticker/search?keyword=hi", ["sticker", "search", "hi", "-j"]],
    ["/v1/profiles/t/sticker/detail?stickerIds=10", ["sticker", "detail", "10", "-j"]],
    ["/v1/profiles/t/msg/recent?threadId=300&group=true&count=5", ["msg", "recent", "300", "-g", "-n", "5", "-j"]],
    ["/v1/profiles/t/msg/list-pins", ["msg", "list-pins", "-j"]],
    ["/v1/profiles/t/db/status", ["db", "status", "-j"]],
  ];
  const cliHome = await makeHome(["t"]);
  t.after(() => fs.rm(cliHome, { recursive: true, force: true }));
  for (const [urlPath, args] of pairs) {
    const reply = await call(base, "GET", urlPath);
    assert.equal(reply.status, 200, `${urlPath}: ${reply.text}`);
    if (args.length === 0) continue;
    const cli = await runCli(["--profile", "t", ...args], { home: cliHome, fixture });
    assert.equal(cli.status, 0, cli.stderr);
    const normalize = (value: unknown) =>
      JSON.parse(
        JSON.stringify(value)
          .split(cliHome)
          .join("<HOME>")
          .split(home)
          .join("<HOME>")
          .replace(/"updatedAt":"[^"]*"/g, '"updatedAt":"<T>"'),
      );
    assert.deepEqual(normalize(reply.body), normalize(JSON.parse(cli.stdout)), urlPath);
  }

  await t.test("msg send makes the same zca-js calls as the CLI", async () => {
    const reply = await call(base, "POST", "/v1/profiles/t/msg/send", {
      json: { threadId: "300", message: "**hi** @Friend A", group: true },
    });
    assert.equal(reply.status, 200, reply.text);
    assert.deepEqual(reply.body, baseFixture.responses!.sendMessage);
    const cli = await runCli(["--profile", "t", "msg", "send", "300", "**hi** @Friend A", "-g"], {
      home: cliHome,
      fixture,
    });
    assert.equal(cli.status, 0, cli.stderr);
    const cliSend = cli.calls.filter((entry) => entry.method === "sendMessage");
    const httpSend = calls.filter((entry) => entry.method === "sendMessage");
    assert.equal(cliSend.length, 1);
    assert.equal(httpSend.length, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(httpSend[0].args)), cliSend[0].args);
  });
});

test("request validation", async (t) => {
  const { app, base, calls } = await start({ bodyLimit: 2048 });
  t.after(() => app.close());

  const send = (json: unknown) => call(base, "POST", "/v1/profiles/t/msg/send", { json });

  assert.equal((await send({ threadId: "200" })).status, 400); // message missing
  const unknown = await send({ threadId: "200", message: "hi", bogus: 1 });
  assert.equal(unknown.status, 400);
  assert.match(unknown.body.error.message, /Unknown field "bogus"/);
  assert.equal((await send({ threadId: "../etc", message: "hi" })).status, 400);
  assert.equal((await send({ threadId: "200", message: 5 })).status, 400);
  assert.equal((await send({ threadId: "200", message: "hi", group: "yes" })).status, 400);

  const tooLarge = await send({ threadId: "200", message: "x".repeat(4096) });
  assert.equal(tooLarge.status, 413);
  assert.equal(tooLarge.body.error.code, "bad_request");

  const notJson = await call(base, "POST", "/v1/profiles/t/msg/send", {
    body: "threadId=200",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
  });
  assert.equal(notJson.status, 415);
  const badJson = await call(base, "POST", "/v1/profiles/t/msg/send", {
    body: "{",
    headers: { "Content-Type": "application/json" },
  });
  assert.equal(badJson.status, 400);
  const multipartNotAllowed = await call(base, "POST", "/v1/profiles/t/msg/send", { body: new FormData() });
  assert.equal(multipartNotAllowed.status, 415);
  const queryOnPost = await call(base, "POST", "/v1/profiles/t/msg/send?threadId=1", { json: { message: "x" } });
  assert.equal(queryOnPost.status, 400);
  const unknownQuery = await call(base, "GET", "/v1/profiles/t/group/info?groupId=300&x=1");
  assert.equal(unknownQuery.status, 400);

  assert.equal(calls.filter((entry) => entry.method === "sendMessage").length, 0);
});

test("msg since", async (t) => {
  const now = Date.now();
  const recent = (offsetMs: number) => String(now - offsetMs);
  const fixture = fixtureWith(
    {},
    {
      oldMessages: {
        // Oldest first; the first page of each stream is older than the ts asked for.
        user: [
          [{ threadId: "200", type: 0, data: { msgId: "8999", cliMsgId: "9099", uidFrom: "200", idTo: ME, ts: recent(900_000), msgType: "webchat", content: "too old" } }],
          [{ threadId: "200", type: 0, data: { msgId: "9001", cliMsgId: "9101", uidFrom: "200", idTo: ME, dName: "Friend A", ts: recent(5_000), msgType: "webchat", content: "hi" } }],
          [{ threadId: "200", type: 0, data: { msgId: "9002", cliMsgId: "9102", uidFrom: "0", idTo: "200", ts: recent(1_000), msgType: "webchat", content: "mine" } }],
        ],
        group: [
          [{ threadId: "300", type: 1, data: { msgId: "9000", cliMsgId: "9100", uidFrom: "201", idTo: "300", ts: recent(600_000), msgType: "webchat", content: "too old" } }],
          [{ threadId: "300", type: 1, data: { msgId: "9003", cliMsgId: "9103", uidFrom: "201", idTo: "300", dName: "B", ts: recent(3_000), msgType: "webchat", content: "group hi" } }],
        ],
      },
      delays: { "listener.requestOldMessages": 100 },
    },
  );
  const { app, base } = await start({}, { fixture });
  t.after(() => app.close());
  const since = (query: string) => call(base, "GET", `/v1/profiles/t/msg/since${query}`);

  await t.test("messages since ts, oldest first, in the listen --raw shape", async () => {
    const reply = await since(`?ts=${now - 60_000}`);
    assert.equal(reply.status, 200, reply.text);
    assert.deepEqual(
      reply.body.messages.map((message: any) => message.msgId),
      ["9001", "9003", "9002"],
    );
    assert.equal(reply.body.complete, true);
    assert.deepEqual(reply.body.stopReason, { user: "empty", group: "empty" });
    assert.deepEqual(reply.body.pages, { user: 4, group: 3 });
    assert.equal(reply.body.oldestTs, now - 900_000);
    const own = reply.body.messages.find((message: any) => message.msgId === "9002");
    assert.equal(own.senderId, ME);
    assert.equal(own.metadata.isGroup, false);
    assert.equal(own.chatType, "user");
    const group = reply.body.messages.find((message: any) => message.msgId === "9003");
    assert.equal(group.metadata.isGroup, true);
    assert.equal(group.ts, recent(3_000));
    assert.equal(group.timestamp, Math.floor((now - 3_000) / 1000));
  });

  await t.test("a read cut by maxPages says so", async () => {
    const reply = await since(`?ts=${now - 60_000}&maxPages=1`);
    assert.equal(reply.status, 200, reply.text);
    assert.deepEqual(reply.body.messages, []);
    assert.equal(reply.body.complete, false);
    assert.deepEqual(reply.body.stopReason, { user: "max_pages", group: "max_pages" });
  });

  await t.test("through listen.sock of a running listen", async () => {
    const listenerCalls: Call[] = [];
    const ipcServer = await ipc.startListenerIpcServer(trackedApi("u-listener", fixture, listenerCalls), "u", "session-since");
    assert.ok(ipcServer);
    try {
      // The server's own session has no history: what comes back was read by the listener.
      const { app: ipcApp, base: ipcBase } = await start({}, { fixture: fixtureWith({}, { oldMessages: {} }) });
      try {
        const reply = await call(ipcBase, "GET", `/v1/profiles/u/msg/since?ts=${now - 60_000}`);
        assert.equal(reply.status, 200, reply.text);
        assert.deepEqual(
          reply.body.messages.map((message: any) => message.msgId),
          ["9001", "9003", "9002"],
        );
        assert.equal(reply.body.complete, true);
        assert.deepEqual(reply.body.pages, { user: 4, group: 3 });
      } finally {
        await ipcApp.close();
      }
    } finally {
      await ipcServer!.close();
    }
  });

  await t.test("ts is required, an integer, and not too old; maxPages is 1-200", async () => {
    for (const query of ["", "?ts=", "?ts=abc", "?ts=1.5", `?ts=${now - 73 * 3600_000}`, `?ts=${now}&maxPages=500`, `?ts=${now}&maxPages=0`, `?ts=${now}&bogus=1`]) {
      const reply = await since(query);
      assert.equal(reply.status, 400, `${query}: ${reply.text}`);
      assert.equal(reply.body.error.code, "bad_request");
    }
  });

  await t.test("one msg since per profile at a time", async () => {
    const [first, second] = await Promise.all([since(`?ts=${now - 60_000}`), since(`?ts=${now - 60_000}`)]);
    const statuses = [first.status, second.status].sort();
    assert.deepEqual(statuses, [200, 409]);
    const conflict = first.status === 409 ? first : second;
    assert.equal(conflict.body.error.code, "conflict");
    assert.equal((await since(`?ts=${now - 60_000}`)).status, 200);
  });
});

test("errors map to the documented codes and never leak secrets", async (t) => {
  const { app, base } = await start(
    {},
    {
      fixture: fixtureWith({
        sendMessage: { __throw: { message: "Zalo said no", code: 114 } },
        fetchAccountInfo: {
          profile: { userId: ME, displayName: "Fake Me", imei: "FAKE-IMEI-SECRET", note: "jar FAKE-COOKIE-SECRET" },
        },
        getContext: { cookie: "FAKE-COOKIE-SECRET" },
      }),
    },
  );
  t.after(() => app.close());

  const zalo = await call(base, "POST", "/v1/profiles/t/msg/send", { json: { threadId: "200", message: "hi" } });
  assert.equal(zalo.status, 502);
  assert.deepEqual(zalo.body, { error: { code: "zalo_error", message: "Zalo said no" } });

  const me = await call(base, "GET", "/v1/profiles/t/me/info");
  assert.equal(me.status, 200);
  assert.ok(me.text.includes("[redacted]"));

  const noCreds = await call(base, "GET", "/v1/profiles/nocreds/me/info");
  assert.equal(noCreds.status, 409);
  assert.equal(noCreds.body.error.code, "not_logged_in");
  const dbOnly = await call(base, "GET", "/v1/profiles/nocreds/db/status");
  assert.equal(dbOnly.status, 200);

  const replyIdWithoutDb = await call(base, "POST", "/v1/profiles/t/msg/send", {
    json: { threadId: "200", message: "x", replyId: "7001" },
  });
  assert.equal(replyIdWithoutDb.status, 409);
  assert.equal(replyIdWithoutDb.body.error.code, "conflict");

  const status = await call(base, "GET", "/v1/profiles/t/auth/status");
  assert.equal(status.status, 200);
  assert.equal(status.body.loggedIn, true);
  assert.ok(!("cookie" in status.body));
});

test("login failures and session expiry", async (t) => {
  await t.test("a session rejected by Zalo is logged in again once", async () => {
    const expired = fixtureWith({ getAllGroups: { __throw: { message: "Request failed with status code 401" } } });
    const { app, base, logins } = await start({}, { fixture: (_profile, attempt) => (attempt === 1 ? expired : fixtureWith()) });
    t.after(() => app.close());
    const reply = await call(base, "GET", "/v1/profiles/t/group/list");
    assert.equal(reply.status, 200, reply.text);
    assert.equal(logins.get("t"), 2);
    // the new session is reused
    assert.equal((await call(base, "GET", "/v1/profiles/t/group/list")).status, 200);
    assert.equal(logins.get("t"), 2);
  });

  await t.test("a second rejection is not_logged_in", async () => {
    const expired = fixtureWith({ getAllGroups: { __throw: { message: "Request failed with status code 401" } } });
    const { app, base, logins } = await start({}, { fixture: expired });
    t.after(() => app.close());
    const reply = await call(base, "GET", "/v1/profiles/t/group/list");
    assert.equal(reply.status, 409);
    assert.equal(reply.body.error.code, "not_logged_in");
    assert.equal(logins.get("t"), 2);
  });

  await t.test("a login error is not_logged_in", async () => {
    const calls: Call[] = [];
    const app = createServeApp(baseConfig(), {
      version: "x",
      log: () => undefined,
      apiFactory: async () => {
        throw new ZaloApiError("Login failed: session expired", null);
      },
    });
    const base = `http://${await app.listen()}`;
    t.after(() => app.close());
    const reply = await call(base, "GET", "/v1/profiles/t/me/info");
    assert.equal(reply.status, 409);
    assert.equal(reply.body.error.code, "not_logged_in");
    assert.equal(calls.length, 0);
  });

  await t.test("logout drops the pooled session", async () => {
    const tmpHomeProfile = "u";
    const { app, base } = await start();
    t.after(() => app.close());
    assert.equal((await call(base, "GET", `/v1/profiles/${tmpHomeProfile}/me/id`)).status, 200);
    const out = await call(base, "POST", `/v1/profiles/${tmpHomeProfile}/auth/logout`);
    assert.deepEqual(out.body, { profile: "u", loggedOut: true });
    const after = await call(base, "GET", `/v1/profiles/${tmpHomeProfile}/me/id`);
    assert.equal(after.status, 409);
    await store.saveCredentials("u", {
      imei: "FAKE-IMEI-SECRET",
      cookie: [{ key: "zpw_sek", value: "FAKE-COOKIE-SECRET" }] as any,
      userAgent: "fake-agent",
    });
  });
});

test("per-profile queue", async (t) => {
  await t.test("writes of one profile run one at a time with the configured gap", async () => {
    const { app, base, calls } = await start(
      { writeIntervalMs: 120 },
      { fixture: fixtureWith({}, { delays: { sendMessage: 40 } } as Partial<FakeFixture>) },
    );
    t.after(() => app.close());
    const replies = await Promise.all(
      [1, 2, 3].map((n) =>
        call(base, "POST", "/v1/profiles/t/msg/send", { json: { threadId: "200", message: `m${n}`, raw: true } }),
      ),
    );
    assert.deepEqual(replies.map((reply) => reply.status), [200, 200, 200]);
    const sends = calls.filter((entry) => entry.method === "sendMessage").sort((a, b) => a.start - b.start);
    assert.equal(sends.length, 3);
    for (let i = 1; i < sends.length; i += 1) {
      assert.ok(sends[i].start >= sends[i - 1].end!, "writes overlapped");
      assert.ok(sends[i].start - sends[i - 1].start >= 110, `gap ${sends[i].start - sends[i - 1].start}ms`);
    }
  });

  await t.test("profiles do not wait on each other", async () => {
    const slow = fixtureWith({}, { delays: { sendMessage: 600 } } as Partial<FakeFixture>);
    const { app, base } = await start({}, { fixture: (profile) => (profile === "t" ? slow : fixtureWith()) });
    t.after(() => app.close());
    const started = Date.now();
    const slowReply = call(base, "POST", "/v1/profiles/t/msg/send", { json: { threadId: "200", message: "slow" } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const fast = await call(base, "POST", "/v1/profiles/u/msg/send", { json: { threadId: "200", message: "fast" } });
    assert.equal(fast.status, 200);
    assert.ok(Date.now() - started < 500, "profile u waited for profile t");
    assert.equal((await slowReply).status, 200);
  });

  await t.test("reads run in parallel with writes", async () => {
    const slow = fixtureWith({}, { delays: { sendMessage: 600 } } as Partial<FakeFixture>);
    const { app, base } = await start({}, { fixture: slow });
    t.after(() => app.close());
    const started = Date.now();
    const write = call(base, "POST", "/v1/profiles/t/msg/send", { json: { threadId: "200", message: "slow" } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal((await call(base, "GET", "/v1/profiles/t/group/list")).status, 200);
    assert.ok(Date.now() - started < 500);
    await write;
  });

  await t.test("a full queue answers 429 with Retry-After", async () => {
    const slow = fixtureWith({}, { delays: { sendMessage: 300 } } as Partial<FakeFixture>);
    const { app, base } = await start({ queueMax: 2 }, { fixture: slow });
    t.after(() => app.close());
    const replies = await Promise.all(
      [1, 2, 3, 4].map((n) =>
        call(base, "POST", "/v1/profiles/t/msg/send", { json: { threadId: "200", message: `m${n}` } }),
      ),
    );
    const limited = replies.filter((reply) => reply.status === 429);
    assert.ok(limited.length >= 1, JSON.stringify(replies.map((reply) => reply.status)));
    assert.equal(limited[0].body.error.code, "rate_limited");
    assert.ok(limited[0].headers.get("retry-after"));
    assert.equal(replies.filter((reply) => reply.status === 200).length, 2);
  });
});

test("jobs: db sync and QR login", async (t) => {
  await t.test("db sync runs as a job, one at a time per profile", async () => {
    const slow = fixtureWith({}, { delays: { getAllFriends: 300 } } as Partial<FakeFixture>);
    const { app, base } = await start({}, { fixture: slow });
    t.after(() => app.close());
    assert.equal((await call(base, "POST", "/v1/profiles/t/db/enable")).status, 200);
    const first = await call(base, "POST", "/v1/profiles/t/db/sync/friends");
    assert.equal(first.status, 202, first.text);
    assert.equal(first.body.kind, "db-sync");
    const second = await call(base, "POST", "/v1/profiles/t/db/sync/groups");
    assert.equal((await call(base, "POST", "/v1/profiles/t/db/sync/group", { json: {} })).status, 400);
    assert.equal((await call(base, "POST", "/v1/profiles/t/db/sync", { json: { mode: "all" } })).status, 400);
    const cancel = await call(base, "DELETE", `/v1/profiles/t/jobs/${first.body.jobId}`);
    assert.equal(cancel.status, 409);
    assert.equal(second.status, 409);
    assert.equal(second.headers.get("x-openzca-job"), first.body.jobId);
    const done = await waitJob(base, "t", first.body.jobId);
    assert.equal(done.status, "done", JSON.stringify(done));
    assert.ok(done.result && typeof done.result === "object");
    const list = await call(base, "GET", "/v1/profiles/t/jobs");
    assert.ok(list.body.jobs.some((job: { jobId: string }) => job.jobId === first.body.jobId));
    // other profiles cannot see the job
    assert.equal((await call(base, "GET", `/v1/profiles/u/jobs/${first.body.jobId}`)).status, 404);
    const friends = await call(base, "GET", "/v1/profiles/t/db/friend/list");
    assert.equal(friends.status, 200);
    assert.ok(Array.isArray(friends.body) && friends.body.length === 2, friends.text);
  });

  await t.test("QR login returns the QR code and adopts the session", async () => {
    let releaseScan!: () => void;
    const scanned = new Promise<void>((resolve) => {
      releaseScan = resolve;
    });
    const { app, base, logins } = await start(
      {},
      {
        qrLogin: async (profile, hooks, signal) => {
          hooks.onQr("QUJD");
          await Promise.race([
            scanned,
            new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))),
          ]);
          hooks.onScanned?.("Fake Scanner");
          await store.saveCredentials(profile, {
            imei: "FAKE-IMEI-SECRET",
            cookie: [{ key: "zpw_sek", value: "FAKE-COOKIE-SECRET" }] as any,
            userAgent: "fake-agent",
          });
          return trackedApi(profile, fixtureWith(), []);
        },
      },
    );
    t.after(() => app.close());
    const started = await call(base, "POST", "/v1/profiles/nocreds/auth/login");
    assert.equal(started.status, 202, started.text);
    assert.equal(started.body.status, "qr");
    assert.equal(started.body.qr, "data:image/png;base64,QUJD");
    const again = await call(base, "POST", "/v1/profiles/nocreds/auth/login");
    assert.equal(again.status, 202);
    assert.equal(again.body.jobId, started.body.jobId);
    assert.equal(again.body.qr, started.body.qr);
    releaseScan();
    const done = await waitJob(base, "nocreds", started.body.jobId);
    assert.equal(done.status, "done");
    assert.equal(done.result.userId, ME);
    assert.equal(done.result.loggedIn, true);
    assert.equal(done.qr, undefined);
    // the adopted session is used without another stored-credentials login
    assert.equal((await call(base, "GET", "/v1/profiles/nocreds/me/id")).status, 200);
    assert.equal(logins.get("nocreds") ?? 0, 0);
    await store.clearCredentials("nocreds");
  });

  await t.test("a QR login can be cancelled", async () => {
    const { app, base } = await start(
      {},
      {
        qrLogin: async (_profile, hooks, signal) => {
          hooks.onQr("QUJD");
          await new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
          throw new Error("unreachable");
        },
      },
    );
    t.after(() => app.close());
    const started = await call(base, "POST", "/v1/profiles/nocreds/auth/login");
    const cancelled = await call(base, "DELETE", `/v1/profiles/nocreds/jobs/${started.body.jobId}`);
    assert.equal(cancelled.status, 202);
    const final = await waitJob(base, "nocreds", started.body.jobId);
    assert.equal(final.status, "cancelled");
  });
});

test("media inputs", async (t) => {
  const mediaRoot = await fs.mkdtemp(path.join(os.tmpdir(), "openzca-media-root-"));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "openzca-media-outside-"));
  t.after(() => fs.rm(mediaRoot, { recursive: true, force: true }));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  await fs.writeFile(path.join(mediaRoot, "a.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  await fs.writeFile(path.join(outside, "secret.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  await fs.symlink(path.join(outside, "secret.jpg"), path.join(mediaRoot, "link.jpg"));

  const { app, base, calls } = await start({ mediaRoot });
  t.after(() => app.close());
  const image = (json: Record<string, unknown>) =>
    call(base, "POST", "/v1/profiles/lease/msg/image", { json: { threadId: "200", ...json } });

  await t.test("paths under the media root are accepted", async () => {
    const reply = await image({ file: "a.jpg", message: "cap" });
    assert.equal(reply.status, 200, reply.text);
    const send = calls.filter((entry) => entry.profile === "lease" && entry.method === "sendMessage").at(-1)!;
    const payload = send.args[0] as { attachments: string[]; msg: string };
    assert.deepEqual(payload.attachments, [await fs.realpath(path.join(mediaRoot, "a.jpg"))]);
  });

  await t.test("without a running listen, file uploads take a short WebSocket lease", async () => {
    await fs.writeFile(path.join(mediaRoot, "doc.txt"), "hello\n");
    const reply = await call(base, "POST", "/v1/profiles/lease/msg/upload", {
      json: { threadId: "200", file: "doc.txt" },
    });
    assert.equal(reply.status, 200, reply.text);
    const send = calls.filter((entry) => entry.profile === "lease" && entry.method === "sendMessage").at(-1)!;
    assert.deepEqual((send.args[0] as { attachments: string[] }).attachments, [
      await fs.realpath(path.join(mediaRoot, "doc.txt")),
    ]);
    // the transient owner lock is gone once the request is done
    await assert.rejects(fs.access(ipc.getListenerOwnerLockPath("lease")));
  });

  await t.test("'..', outside paths and symlinks out of the root are refused", async () => {
    for (const file of ["../secret.jpg", path.join(outside, "secret.jpg"), "link.jpg", "/etc/hosts"]) {
      const reply = await image({ file });
      assert.equal(reply.status, 400, `${file}: ${reply.text}`);
      assert.equal(reply.body.error.code, "bad_request");
    }
    const missing = await image({ file: "missing.jpg" });
    assert.equal(missing.status, 404);
    const viaUrlList = await image({ url: [path.join(outside, "secret.jpg")] });
    assert.equal(viaUrlList.status, 400);
  });

  await t.test("private and non-http URLs are refused", async () => {
    for (const url of ["http://127.0.0.1/x.jpg", "http://[::1]/x.jpg", "http://10.1.2.3/x.jpg", "ftp://example.test/x"]) {
      const reply = await image({ url: [url] });
      assert.equal(reply.status, 400, `${url}: ${reply.text}`);
    }
  });

  await t.test("multipart upload", async () => {
    const form = new FormData();
    form.set("threadId", "200");
    form.set("message", "from upload");
    form.set("file", new Blob([Buffer.from([0xff, 0xd8, 0xff, 0xd9])], { type: "image/jpeg" }), "../../evil name.jpg");
    const reply = await call(base, "POST", "/v1/profiles/lease/msg/image", { body: form });
    assert.equal(reply.status, 200, reply.text);
    const send = calls.filter((entry) => entry.profile === "lease" && entry.method === "sendMessage").at(-1)!;
    const payload = send.args[0] as { attachments: string[]; msg: string };
    assert.equal(payload.msg, "from upload");
    assert.equal(payload.attachments.length, 1);
    assert.match(path.basename(payload.attachments[0]), /^1-evil_name\.jpg$/);
    await assert.rejects(fs.access(payload.attachments[0]), "upload temp file was not removed");
  });

  await t.test("raw body upload (fields in the query string)", async () => {
    const reply = await call(base, "POST", "/v1/profiles/lease/msg/image?threadId=200&message=raw%20cap", {
      body: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      headers: { "Content-Type": "image/jpeg", "X-Openzca-Filename": "photo.jpg" },
    });
    assert.equal(reply.status, 200, reply.text);
    const send = calls.filter((entry) => entry.profile === "lease" && entry.method === "sendMessage").at(-1)!;
    const payload = send.args[0] as { attachments: string[]; msg: string };
    assert.equal(payload.msg, "raw cap");
    assert.match(path.basename(payload.attachments[0]), /^1-photo\.jpg$/);
    const unnamed = await call(base, "POST", "/v1/profiles/lease/msg/image?threadId=200", {
      body: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      headers: { "Content-Type": "image/png" },
    });
    assert.equal(unnamed.status, 200);
    const last = calls.filter((entry) => entry.profile === "lease" && entry.method === "sendMessage").at(-1)!;
    assert.match((last.args[0] as { attachments: string[] }).attachments[0], /upload\.png$/);
  });

  await t.test("uploads over the limit are 413", async () => {
    const { app: small, base: smallBase } = await start({ mediaRoot, uploadLimit: 16 });
    t.after(() => small.close());
    const form = new FormData();
    form.set("threadId", "200");
    form.set("file", new Blob([Buffer.alloc(1024)]), "big.jpg");
    const reply = await call(smallBase, "POST", "/v1/profiles/lease/msg/image", { body: form });
    assert.equal(reply.status, 413);
  });

  await t.test("local paths are refused without a media root", async () => {
    const { app: noRoot, base: noRootBase } = await start();
    t.after(() => noRoot.close());
    const reply = await call(noRootBase, "POST", "/v1/profiles/lease/msg/image", {
      json: { threadId: "200", file: path.join(mediaRoot, "a.jpg") },
    });
    assert.equal(reply.status, 400);
    assert.match(reply.body.error.message, /media-root/);
  });
});

test("WebSocket work goes through a running listen", async (t) => {
  const mediaRoot = await fs.mkdtemp(path.join(os.tmpdir(), "openzca-media-root-"));
  t.after(() => fs.rm(mediaRoot, { recursive: true, force: true }));
  await fs.writeFile(path.join(mediaRoot, "a.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  await fs.writeFile(path.join(mediaRoot, "doc.txt"), "hello\n");
  await fs.writeFile(path.join(mediaRoot, "v.mp4"), "fake mp4");
  await fs.writeFile(path.join(mediaRoot, "voice.aac"), "fake aac");

  const listenerCalls: Call[] = [];
  const listenerApi = trackedApi("lsn-listener", fixtureWith(), listenerCalls);
  const ipcServer = await ipc.startListenerIpcServer(listenerApi, "lsn", "session-test");
  assert.ok(ipcServer);
  t.after(() => ipcServer!.close());

  const { app, base, calls } = await start({ mediaRoot });
  t.after(() => app.close());

  await t.test("uploads are sent by the listener process", async () => {
    const reply = await call(base, "POST", "/v1/profiles/lsn/msg/upload", {
      json: { threadId: "200", file: "doc.txt", message: "cap" },
    });
    assert.equal(reply.status, 200, reply.text);
    const send = listenerCalls.filter((entry) => entry.method === "sendMessage").at(-1)!;
    assert.equal((send.args[0] as { msg: string }).msg, "cap");
    assert.ok(!calls.some((entry) => entry.profile === "lsn" && entry.method === "sendMessage"));
  });

  await t.test("uploadAttachment is routed to the listener (voice)", async () => {
    const reply = await call(base, "POST", "/v1/profiles/lsn/msg/voice", {
      json: { threadId: "200", file: "voice.aac" },
    });
    assert.equal(reply.status, 200, reply.text);
    assert.ok(listenerCalls.some((entry) => entry.method === "uploadAttachment"));
    assert.ok(!calls.some((entry) => entry.profile === "lsn" && entry.method === "uploadAttachment"));
    assert.ok(calls.some((entry) => entry.profile === "lsn" && entry.method === "sendVoice"));
  });

  await t.test("history crawls use the listener's WebSocket", async () => {
    const reply = await call(base, "GET", "/v1/profiles/lsn/msg/recent?threadId=200&count=5");
    assert.equal(reply.status, 200, reply.text);
    assert.equal(reply.body.threadId, "200");
    assert.equal(reply.body.messages.length, 1);
  });

  await t.test("a protocol-1 listener answers 409 for WebSocket work", async () => {
    const socketPath = ipc.getListenIpcSocketPath("old");
    await fs.rm(socketPath, { force: true });
    const legacy = net.createServer((socket) => {
      socket.setEncoding("utf8");
      socket.once("data", (line: string) => {
        const request = JSON.parse(line.split("\n")[0]);
        socket.end(
          `${JSON.stringify({ kind: "upload_result", requestId: request.requestId, ok: false, error: "Unsupported IPC request kind." })}\n`,
        );
      });
    });
    await new Promise<void>((resolve) => legacy.listen(socketPath, resolve));
    t.after(() => new Promise<void>((resolve) => legacy.close(() => resolve())));
    const recent = await call(base, "GET", "/v1/profiles/old/msg/recent?threadId=200");
    assert.equal(recent.status, 409, recent.text);
    assert.equal(recent.body.error.code, "conflict");
    const video = await call(base, "POST", "/v1/profiles/old/msg/video", { json: { threadId: "200", file: "v.mp4" } });
    assert.equal(video.status, 409, video.text);
    // plain sends still work
    const text = await call(base, "POST", "/v1/profiles/old/msg/send", { json: { threadId: "200", message: "hi" } });
    assert.equal(text.status, 200);
  });

  void ThreadType;
});

test("Unix socket without a token", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ozs-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const socketPath = path.join(dir, "api.sock");
  const app = createServeApp(baseConfig({ socketPath, tokens: [] }), {
    version: "x",
    log: () => undefined,
    apiFactory: async (profile) => trackedApi(profile, fixtureWith(), []),
  });
  await app.listen();
  const stat = await fs.stat(socketPath);
  assert.equal(stat.mode & 0o077, 0);
  const body = await new Promise<string>((resolve, reject) => {
    const req = http.request({ socketPath, path: "/v1/profiles/t/me/id", method: "GET" }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => resolve(data));
    });
    req.on("error", reject);
    req.end();
  });
  assert.deepEqual(JSON.parse(body), { userId: ME });
  await app.close();
  await assert.rejects(fs.access(socketPath));
});

test("graceful close waits for in-flight requests and refuses new ones", async () => {
  const slow = fixtureWith({}, { delays: { sendMessage: 400 } } as Partial<FakeFixture>);
  const { app, base } = await start({}, { fixture: slow });
  const inFlight = call(base, "POST", "/v1/profiles/t/msg/send", { json: { threadId: "200", message: "late" } });
  await new Promise((resolve) => setTimeout(resolve, 100));
  const closing = app.close();
  assert.equal(app.draining, true);
  const reply = await inFlight;
  assert.equal(reply.status, 200);
  await closing;
  await assert.rejects(fetch(`${base}/v1/health`));
});
