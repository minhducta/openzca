// `msg since`: the old_messages crawl from the oldest page forward, and its listen-compatible payloads.
// Uses scripted listeners; never talks to Zalo.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { GroupMessage, ThreadType, UserMessage } from "zca-js";
import { oldMessagesPage } from "./fixtures/fake-zca/old-messages.mjs";
import { ME } from "./helpers/fake-fixture.js";
import { LIVE_MESSAGES } from "./helpers/live-messages.js";

// The scripted messages use small or 2026-01-01 timestamps: no lookback limit here (tested apart).
process.env.OPENZCA_SINCE_MAX_LOOKBACK_MS = String(Number.MAX_SAFE_INTEGER);

const { crawlMessagesSince, buildSincePayloads, isSinceComplete } = await import("../src/lib/msg-since.js");
const { msgSince, validateMsgSinceInput } = await import("../src/lib/ops/msg.js");
const { analyzeInboundMessage, buildListenMessagePayload } = await import("../src/lib/listen-payload.js");
const { OpError } = await import("../src/lib/errors.js");
type OpContext = import("../src/lib/ops/context.js").OpContext;
type ListenerLike = import("../src/lib/listener-ipc.js").ListenerLike;

const SNAPSHOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "listen-output.snap.json");

type Stream = "user" | "group";
type Entry = { threadId: string; type: number; data: Record<string, unknown> };

/** Answers page requests like Zalo does (see old-messages.mjs). Pages are scripted oldest first. */
class PagedListener extends EventEmitter {
  requests: Array<{ stream: Stream; lastId: string | null }> = [];
  starts = 0;
  stops = 0;

  constructor(
    private readonly pages: Partial<Record<Stream, Entry[][]>>,
    private readonly behaviour: {
      /** Pages a stream answers before it goes silent. */
      silentAfter?: Partial<Record<Stream, number>>;
      /** Pages a stream answers before the WebSocket closes. */
      closeAfter?: Partial<Record<Stream, number>>;
      /** Streams whose pages start with the lastId message itself, so the last page repeats forever. */
      repeats?: Stream[];
      delayMs?: number;
    } = {},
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
    const answered = this.requests.filter((request) => request.stream === stream).length - 1;
    if (answered >= (this.behaviour.closeAfter?.[stream] ?? Infinity)) {
      setImmediate(() => this.emit("closed", 1006, ""));
      return;
    }
    if (answered >= (this.behaviour.silentAfter?.[stream] ?? Infinity)) return;
    const messages = this.pages[stream] ?? [];
    let page: Entry[] = oldMessagesPage(messages, lastId);
    if (lastId && this.behaviour.repeats?.includes(stream)) {
      page = [messages.flat().find((message) => message.data.msgId === lastId)!, ...page];
    }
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

const ids = (messages: Array<{ data: Record<string, unknown> }>) => messages.map((message) => message.data.msgId);

/** The shape of ZBH-392: the first page of each stream is older than ts 3000, the newer messages follow. */
function oldFirstPages() {
  return {
    user: [
      [dm("200", 1000), dm("201", 1500)],
      [dm("200", 2500), dm("202", 3000)],
      [dm("200", 5000)],
    ],
    group: [[gm("300", 2000)], [gm("300", 3500), gm("301", 4000)]],
  };
}

test("first pages older than ts do not end the read: every newer message comes back", async () => {
  const pages = oldFirstPages();
  const listener = new PagedListener(pages);
  const result = await crawlMessagesSince(listener.asListener(), { sinceMs: 3000, maxPages: 200, selfId: ME });
  assert.deepEqual(ids(result.messages), ids([pages.user[1][1], ...pages.user[2], ...pages.group[1]]));
  assert.deepEqual(result.stopReason, { user: "empty", group: "empty" });
  assert.equal(isSinceComplete(result.stopReason), true);
  assert.deepEqual(result.pages, { user: 4, group: 3 });
  assert.equal(result.oldestTs, 1000);
  // DMs first, then groups; each lastId is the newest message of the page before; one start, one stop.
  assert.deepEqual(listener.requests, [
    { stream: "user", lastId: null },
    { stream: "user", lastId: pages.user[0][1].data.msgId },
    { stream: "user", lastId: pages.user[1][1].data.msgId },
    { stream: "user", lastId: pages.user[2][0].data.msgId },
    { stream: "group", lastId: null },
    { stream: "group", lastId: pages.group[0][0].data.msgId },
    { stream: "group", lastId: pages.group[1][1].data.msgId },
  ]);
  assert.equal(listener.starts, 1);
  assert.equal(listener.stops, 1);
});

test("a page that is not full is followed by more messages", async () => {
  // As measured: a first page of 34 messages, then a full one of 50, then 22.
  const sizes = [34, 50, 22];
  let ts = 1000;
  const group = sizes.map((size) => Array.from({ length: size }, () => gm("300", ts++)));
  const result = await msgSince(fakeContext(new PagedListener({ group })), { ts: 1000 });
  assert.equal(result.messages.length, 106);
  assert.equal(result.complete, true);
  assert.deepEqual(result.pages, { user: 1, group: 4 });
});

test("nothing newer than ts: no message, complete only after the empty page", async () => {
  const listener = new PagedListener({ user: [[dm("200", 100)], [dm("200", 200)]], group: [[gm("300", 300)]] });
  const result = await msgSince(fakeContext(listener), { ts: 1000 });
  assert.deepEqual(result.messages, []);
  assert.equal(result.complete, true);
  assert.deepEqual(result.stopReason, { user: "empty", group: "empty" });
  assert.deepEqual(result.pages, { user: 3, group: 2 });
  assert.equal(result.oldestTs, 100);
});

test("the next lastId is the newest message of the page, the last one on equal times", async () => {
  const noId = dm("200", 6000, { msgId: "" });
  const tied = [dm("200", 5000), dm("201", 5000)];
  const listener = new PagedListener({ user: [[dm("200", 4000), ...tied, dm("200", 4500), noId]] }, { silentAfter: { user: 1 } });
  await crawlMessagesSince(listener.asListener(), { sinceMs: 1000, maxPages: 200, selfId: ME, idleTimeoutMs: 50 });
  assert.equal(listener.requests[1].lastId, tied[1].data.msgId);
});

test("no_progress: a stream that gives no new lastId ends, incomplete", async (t) => {
  await t.test("a page that repeats", async () => {
    const user = [[dm("200", 4000)], [dm("200", 5000), dm("201", 6000)]];
    const listener = new PagedListener({ user, group: [[gm("300", 5500)]] }, { repeats: ["user"] });
    const result = await msgSince(fakeContext(listener), { ts: 1000 });
    assert.deepEqual(result.stopReason, { user: "no_progress", group: "empty" });
    assert.equal(result.complete, false);
    assert.deepEqual(result.pages, { user: 3, group: 2 });
    // Messages seen on two pages come back once, and all of them oldest first.
    assert.deepEqual(result.messages.map((message) => Number(message.ts)), [4000, 5000, 5500, 6000]);
  });

  await t.test("a page without a msgId", async () => {
    const listener = new PagedListener({ user: [[dm("200", 4000, { msgId: "" })]] });
    const result = await msgSince(fakeContext(listener), { ts: 1000 });
    assert.deepEqual(result.stopReason, { user: "no_progress", group: "empty" });
    assert.equal(result.complete, false);
    assert.equal(result.messages.length, 1);
  });
});

test("a read cut after page 1 is incomplete, also when that page is older than ts", async (t) => {
  const read = (listener: PagedListener, maxPages = 200) =>
    crawlMessagesSince(listener.asListener(), { sinceMs: 3000, maxPages, selfId: ME, idleTimeoutMs: 100 });

  await t.test("max_pages", async () => {
    const result = await read(new PagedListener(oldFirstPages()), 1);
    assert.deepEqual(result.stopReason, { user: "max_pages", group: "max_pages" });
    assert.equal(isSinceComplete(result.stopReason), false);
    assert.deepEqual(result.pages, { user: 1, group: 1 });
    assert.deepEqual(result.messages, []);
  });

  await t.test("timeout: the other stream is still read", async () => {
    const pages = oldFirstPages();
    const listener = new PagedListener(pages, { silentAfter: { user: 1 } });
    const result = await read(listener);
    assert.deepEqual(result.stopReason, { user: "timeout", group: "empty" });
    assert.equal(isSinceComplete(result.stopReason), false);
    assert.deepEqual(ids(result.messages), ids(pages.group[1]));
    assert.equal(listener.stops, 1);
  });

  await t.test("closed WebSocket", async () => {
    const result = await read(new PagedListener(oldFirstPages(), { closeAfter: { user: 1 } }));
    assert.deepEqual(result.stopReason, { user: "closed", group: "closed" });
    assert.equal(isSinceComplete(result.stopReason), false);
  });
});

test("an incomplete read returns what it collected", async () => {
  const user = [[dm("200", 7000)], [dm("200", 8000)], [dm("200", 9000)]];
  const cut = await msgSince(fakeContext(new PagedListener({ user })), { ts: 1000, maxPages: 2 });
  assert.equal(cut.complete, false);
  assert.deepEqual(cut.stopReason, { user: "max_pages", group: "empty" });
  assert.deepEqual(cut.messages.map((message) => Number(message.ts)), [7000, 8000]);

  const closed = await msgSince(fakeContext(new PagedListener({ user }, { closeAfter: { group: 0 } })), { ts: 1000 });
  assert.equal(closed.complete, false);
  assert.deepEqual(closed.stopReason, { user: "empty", group: "closed" });
  assert.equal(closed.messages.length, 3);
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
  const user = entries.filter((entry) => entry.type === ThreadType.User);
  const group = entries.filter((entry) => entry.type === ThreadType.Group);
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
    assert.deepEqual(validateMsgSinceInput({ ts: 5000 }, 6000), { sinceMs: 5000, maxPages: 200 });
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
