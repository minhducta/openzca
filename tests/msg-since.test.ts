// `msg since`: the old_messages crawl that stops at a timestamp, and its listen-compatible payloads.
// Uses scripted listeners; never talks to Zalo.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { GroupMessage, ThreadType, UserMessage } from "zca-js";
import { ME } from "./helpers/fake-fixture.js";
import { LIVE_MESSAGES } from "./helpers/live-messages.js";

// The scripted messages use small or 2026-01-01 timestamps: no lookback limit here (tested apart).
process.env.OPENZCA_SINCE_MAX_LOOKBACK_MS = String(Number.MAX_SAFE_INTEGER);

const { crawlMessagesSince, buildSincePayloads } = await import("../src/lib/msg-since.js");
const { msgSince, validateMsgSinceInput } = await import("../src/lib/ops/msg.js");
const { analyzeInboundMessage, buildListenMessagePayload } = await import("../src/lib/listen-payload.js");
const { OpError } = await import("../src/lib/errors.js");
type OpContext = import("../src/lib/ops/context.js").OpContext;
type ListenerLike = import("../src/lib/listener-ipc.js").ListenerLike;

const SNAPSHOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "listen-output.snap.json");

type Stream = "user" | "group";
type Entry = { threadId: string; type: number; data: Record<string, unknown> };

/** Answers each page request of a stream with the next scripted page (then empty pages). */
class PagedListener extends EventEmitter {
  requests: Array<{ stream: Stream; lastId: string | null }> = [];
  starts = 0;
  stops = 0;

  constructor(
    private readonly pages: Partial<Record<Stream, Entry[][]>>,
    private readonly behaviour: { silent?: Stream[]; closeOn?: Stream; delayMs?: number } = {},
  ) {
    super();
  }

  start(): void {
    this.starts += 1;
    setImmediate(() => this.emit("connected"));
  }

  stop(): void {
    this.stops += 1;
  }

  requestOldMessages(threadType: ThreadType, lastId: string | null = null): void {
    const stream: Stream = threadType === ThreadType.Group ? "group" : "user";
    this.requests.push({ stream, lastId });
    if (this.behaviour.closeOn === stream) {
      setImmediate(() => this.emit("closed", 1006, ""));
      return;
    }
    if (this.behaviour.silent?.includes(stream)) return;
    const index = this.requests.filter((request) => request.stream === stream).length - 1;
    const page = this.pages[stream]?.[index] ?? [];
    setTimeout(() => this.emit("old_messages", structuredClone(page), threadType), this.behaviour.delayMs ?? 0);
  }

  asListener(): ListenerLike {
    return this as unknown as ListenerLike;
  }
}

let nextId = 1;
function dm(threadId: string, ts: number, extra: Record<string, unknown> = {}): Entry {
  const id = String(nextId++);
  return {
    threadId,
    type: ThreadType.User,
    data: { msgId: `m${id}`, cliMsgId: `c${id}`, uidFrom: threadId, idTo: ME, ts: String(ts), msgType: "webchat", content: `dm ${id}`, ...extra },
  };
}
function gm(threadId: string, ts: number, extra: Record<string, unknown> = {}): Entry {
  const id = String(nextId++);
  return {
    threadId,
    type: ThreadType.Group,
    data: { msgId: `g${id}`, cliMsgId: `gc${id}`, uidFrom: "200", dName: "A", idTo: threadId, ts: String(ts), msgType: "webchat", content: `group ${id}`, ...extra },
  };
}

function fakeContext(listener: PagedListener, profile = "since-test"): OpContext {
  const api = {
    getOwnId: () => ME,
    getStickersDetail: async () => [],
  };
  return {
    profile,
    getApi: async () => api as never,
    warn: () => undefined,
    ws: {
      historyListener: async () => listener.asListener(),
      withUploads: async () => {
        throw new Error("no uploads");
      },
      ensureUploadRoute: async () => undefined,
    },
    checkLocalPath: async (input) => input,
  };
}

test("stops a stream at the first page that goes past ts", async () => {
  const listener = new PagedListener({
    user: [
      [dm("200", 5000), dm("201", 4500)],
      [dm("200", 4000), dm("202", 2500)], // 2500 < 3000: past the mark
      [dm("200", 1000)],
    ],
    group: [[gm("300", 3500), gm("300", 2000)]],
  });
  const result = await crawlMessagesSince(listener.asListener(), { sinceMs: 3000, maxPages: 50, selfId: ME });
  assert.deepEqual(result.pages, { user: 2, group: 1 });
  assert.deepEqual(result.stopReason, { user: "reached_ts", group: "reached_ts" });
  assert.deepEqual(
    result.messages.map((message) => message.data.ts).sort(),
    ["3500", "4000", "4500", "5000"],
  );
  assert.equal(result.oldestTs, 2000);
  // DMs first, then groups; cursors move to older pages; one start, one stop.
  assert.deepEqual(
    listener.requests.map((request) => request.stream),
    ["user", "user", "group"],
  );
  assert.equal(listener.requests[0].lastId, null);
  assert.ok(listener.requests[1].lastId);
  assert.equal(listener.starts, 1);
  assert.equal(listener.stops, 1);
});

test("an empty page ends a stream as complete", async () => {
  const listener = new PagedListener({ user: [[dm("200", 5000)], []], group: [] });
  const result = await crawlMessagesSince(listener.asListener(), { sinceMs: 1000, maxPages: 50, selfId: ME });
  assert.deepEqual(result.stopReason, { user: "empty", group: "empty" });
  assert.deepEqual(result.pages, { user: 2, group: 1 });
});

test("dedupes messages seen on two pages and returns them oldest first", async () => {
  const repeated = dm("200", 4000);
  const listener = new PagedListener({
    user: [[dm("200", 6000), repeated], [repeated, dm("201", 3000), dm("201", 100)]],
    group: [[gm("300", 5000), gm("300", 100)]],
  });
  const result = await msgSince(fakeContext(listener), { ts: 2000 });
  assert.equal(result.complete, true);
  assert.deepEqual(
    result.messages.map((message) => Number(message.ts)),
    [3000, 4000, 5000, 6000],
  );
  assert.equal(result.messages.filter((message) => message.msgId === repeated.data.msgId).length, 1);
  assert.equal(result.oldestTs, 100);
});

test("maxPages and timeouts make the result incomplete", async (t) => {
  await t.test("max_pages", async () => {
    const listener = new PagedListener({
      user: [[dm("200", 9000)], [dm("200", 8000)], [dm("200", 7000)]],
      group: [[gm("300", 100)]],
    });
    const result = await msgSince(fakeContext(listener), { ts: 1000, maxPages: 2 });
    assert.equal(result.complete, false);
    assert.deepEqual(result.stopReason, { user: "max_pages", group: "reached_ts" });
    assert.deepEqual(result.pages, { user: 2, group: 1 });
    assert.equal(result.messages.length, 2);
  });

  await t.test("timeout", async () => {
    const listener = new PagedListener({ user: [[dm("200", 9000), dm("200", 100)]] }, { silent: ["group"] });
    const result = await crawlMessagesSince(listener.asListener(), {
      sinceMs: 1000,
      maxPages: 50,
      selfId: ME,
      idleTimeoutMs: 100,
    });
    assert.deepEqual(result.stopReason, { user: "reached_ts", group: "timeout" });
    assert.equal(result.messages.length, 1);
    assert.equal(listener.stops, 1);
  });

  await t.test("closed WebSocket", async () => {
    const listener = new PagedListener({ user: [[dm("200", 9000)]] }, { closeOn: "group" });
    const ctx = fakeContext(listener);
    const result = await msgSince(ctx, { ts: 1000 });
    assert.equal(result.complete, false);
    assert.deepEqual(result.stopReason.group, "closed");
  });
});

test("messages the account sent itself carry its own id as senderId", async () => {
  // As a raw page (uidFrom "0", idTo of the peer) and as zca-js builds it (uidFrom replaced).
  const raw: Entry = {
    threadId: "200",
    type: ThreadType.User,
    data: { msgId: "s1", cliMsgId: "sc1", uidFrom: "0", idTo: "200", ts: "5000", msgType: "webchat", content: "from my phone" },
  };
  const rawGroup: Entry = {
    threadId: "300",
    type: ThreadType.Group,
    data: { msgId: "s2", cliMsgId: "sc2", uidFrom: "0", idTo: "300", ts: "5001", msgType: "webchat", content: "me in group" },
  };
  const built = new UserMessage(ME, { ...raw.data, msgId: "s3", cliMsgId: "sc3", ts: "5002" } as never) as unknown as Entry;
  const listener = new PagedListener({ user: [[raw, built]], group: [[rawGroup]] });
  const result = await msgSince(fakeContext(listener), { ts: 1000 });
  assert.equal(result.messages.length, 3);
  for (const message of result.messages) {
    assert.equal(message.senderId, ME);
    assert.equal((message.metadata as Record<string, unknown>).senderId, ME);
  }
  const dmPayload = result.messages.find((message) => message.msgId === "s1")!;
  assert.equal(dmPayload.threadId, "200");
  assert.equal(dmPayload.toId, "200");
});

test("payloads equal what listen --raw printed for the same messages", async () => {
  const expected = JSON.parse(await fs.readFile(SNAPSHOT, "utf8"));
  // old_messages entries are built by zca-js exactly like live messages.
  const entries = LIVE_MESSAGES.map((live) => {
    const data = structuredClone(live.data);
    return (live.type === ThreadType.Group ? new GroupMessage(ME, data as never) : new UserMessage(ME, data as never)) as unknown as Entry;
  });
  const user = entries.filter((entry) => entry.type === ThreadType.User).reverse();
  const group = entries.filter((entry) => entry.type === ThreadType.Group).reverse();
  const listener = new PagedListener({ user: [user], group: [group] });
  const result = await msgSince(fakeContext(listener), { ts: 1767225600000 });
  assert.equal(result.complete, true);
  // listen prints in arrival order, which is time order here.
  assert.equal(JSON.stringify(result.messages), JSON.stringify(expected));
});

test("media messages: same builder as listen, URLs kept, no local paths", async () => {
  const photo = new UserMessage(ME, {
    msgId: "p1",
    cliMsgId: "pc1",
    uidFrom: "200",
    idTo: "0",
    dName: "Friend A",
    ts: "1767225700000",
    msgType: "chat.photo",
    content: { title: "look", href: "https://example.test/photo.jpg", thumb: "https://example.test/thumb.jpg", params: "" },
    quote: { ownerId: 201, cliMsgId: 1, globalMsgId: 2, cliMsgType: 32, ts: 1, msg: "", attach: JSON.stringify({ href: "https://example.test/q.jpg" }), fromD: "B" },
  } as never) as unknown as Entry;
  const [payload] = await buildSincePayloads([photo as never]);
  assert.ok(payload, "photo message is emitted");

  const analysis = await analyzeInboundMessage(photo as never, { maxMediaFiles: 4, downloadQuoteMedia: true });
  const listenStyle = buildListenMessagePayload(photo as never, analysis, {
    mediaEntries: analysis.remoteMediaUrls.map((mediaUrl) => ({ mediaUrl })),
    quoteMediaEntries: analysis.quoteRemoteMediaUrls.map((mediaUrl) => ({ mediaUrl })),
    includeReplyContext: true,
  });
  assert.equal(JSON.stringify(payload), JSON.stringify(listenStyle!.payload));

  const text = JSON.stringify(payload);
  assert.ok(!/"(quote)?[mM]ediaPaths?"/.test(text), text);
  assert.match(String(payload.mediaUrl), /^https:\/\/example\.test\//);
  assert.equal(payload.mediaKind, "image");
});

test("undo entries are skipped; a blank message is emitted as listen does", async () => {
  const undo = dm("200", 5000, { msgType: "chat.undo", content: { deleteMsg: { globalMsgId: 1 } } });
  const blank = dm("200", 5001, { content: "  " });
  const kept = dm("200", 5002);
  const payloads = await buildSincePayloads([undo, blank, kept] as never);
  assert.deepEqual(
    payloads.map((payload) => [payload.msgId, payload.content]),
    [
      [blank.data.msgId, "<non-text:webchat>"],
      [kept.data.msgId, kept.data.content],
    ],
  );
});

test("input checks and one request per profile", async (t) => {
  await t.test("ts and maxPages", () => {
    for (const ts of ["", "abc", "1.5", "-5", "1e12"]) {
      assert.throws(() => validateMsgSinceInput({ ts }), (error: unknown) => error instanceof OpError && error.code === "bad_request", ts);
    }
    for (const maxPages of ["0", "201", "x"]) {
      assert.throws(() => validateMsgSinceInput({ ts: String(Date.now()), maxPages }), OpError);
    }
    assert.deepEqual(validateMsgSinceInput({ ts: 5000 }, 6000), { sinceMs: 5000, maxPages: 50 });
  });

  await t.test("lookback", () => {
    const saved = process.env.OPENZCA_SINCE_MAX_LOOKBACK_MS;
    try {
      delete process.env.OPENZCA_SINCE_MAX_LOOKBACK_MS;
      const now = Date.now();
      assert.doesNotThrow(() => validateMsgSinceInput({ ts: now - 71 * 3600_000 }, now));
      assert.throws(() => validateMsgSinceInput({ ts: now - 73 * 3600_000 }, now), /OPENZCA_SINCE_MAX_LOOKBACK_MS/);
      process.env.OPENZCA_SINCE_MAX_LOOKBACK_MS = "60000";
      assert.throws(() => validateMsgSinceInput({ ts: now - 120_000 }, now), OpError);
    } finally {
      process.env.OPENZCA_SINCE_MAX_LOOKBACK_MS = saved;
    }
  });

  await t.test("a second request for the same profile is a conflict", async () => {
    const slow = new PagedListener({ user: [[dm("200", 9000)]], group: [[gm("300", 9000)]] }, { delayMs: 150 });
    const first = msgSince(fakeContext(slow, "busy"), { ts: 1000 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await assert.rejects(
      msgSince(fakeContext(new PagedListener({}), "busy"), { ts: 1000 }),
      (error: unknown) => error instanceof OpError && error.code === "conflict",
    );
    // other profiles are not blocked
    const other = await msgSince(fakeContext(new PagedListener({}), "free"), { ts: 1000 });
    assert.equal(other.complete, true);
    assert.equal((await first).messages.length, 2);
    // and the profile is free again afterwards
    await msgSince(fakeContext(new PagedListener({}), "busy"), { ts: 1000 });
  });
});
