/** The measurements, on made-up histories. */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { pickConversations, startOfDay, summarize } from "../src/conversations.ts";
import {
  addItems,
  createHasher,
  mergeHistory,
  readPhoneMessage,
  readReference,
  recalledId,
  type History,
  type Reference,
  type SyncedConversation,
  type SyncedItem,
} from "../src/history.ts";
import { compare, describeHistory, judge, missedLive, type Evidence } from "../src/measure.ts";
import { checkPhotos } from "../src/photos.ts";

const T = Date.UTC(2026, 11, 20, 5);
const DAY = 24 * 3_600_000;
const hash = createHasher();

let n = 0;
const item = (over: Partial<SyncedItem> = {}): SyncedItem => {
  n++;
  return { msgId: `m${n}`, cliMsgId: `c${n}`, direction: "in", ts: T + n * 1_000, type: "text", hash: `h${n}`, senderMissing: false, photoUrl: null, ...over };
};
const thread = (id: string | null, items: SyncedItem[], over: Partial<SyncedConversation> = {}): SyncedConversation => ({
  partition: `oneone/${id ?? `x${n}`}`,
  threadId: id,
  chat: "direct",
  lastTs: T + DAY,
  items,
  ...over,
});
const historyOf = (list: SyncedConversation[], errors: History["errors"] = []): History => ({
  from: T - 30 * DAY,
  listedAt: T + DAY,
  conversations: new Map(list.map((c) => [c.partition, c])),
  errors,
});
const refOf = (i: SyncedItem, threadId: string, over: Partial<Reference> = {}): Reference => ({
  threadId,
  chat: "direct",
  msgId: i.msgId,
  cliMsgId: i.cliMsgId,
  direction: i.direction,
  ts: i.ts,
  type: i.type,
  hash: i.hash,
  ...over,
});
const none = new Set<string>();

describe("reading messages", () => {
  const phoneText = { senderId: "s", clientId: "11", globalId: "0", msgType: 0, timestamp: T, content: "Chào  bạn " };

  test('msgId "0" is no id; the text is hashed, not kept', () => {
    const read = readPhoneMessage(phoneText, hash);
    assert.deepEqual([read.msgId, read.cliMsgId, read.type], [null, "11", "text"]);
    assert.ok(!JSON.stringify(read).includes("Chào"));
  });

  test("a live message and its copy on the phone get the same hash, for text, photo and sticker", () => {
    const live = (msgType: string, content: unknown) =>
      readReference({ threadId: "t", isSelf: false, data: { msgId: "1", cliMsgId: "2", ts: String(T), msgType, content } }, "direct", hash)!;
    const same: [string, unknown, object][] = [
      ["webchat", "Chào  bạn".normalize("NFD"), phoneText],
      ["chat.photo", { href: "https://p.example/a.jpg?sig=1", thumb: "x" }, { msgType: 3, content: "", meta: { attachs: [{ href: "https://p.example/a.jpg?sig=2" }] } }],
      ["chat.sticker", { id: 77, catId: 5, type: 7 }, { msgType: 10, content: "", meta: { attachs: [{ id: 77 }] } }],
    ];
    for (const [msgType, content, phone] of same) {
      const read = readPhoneMessage({ ...phoneText, ...phone }, hash);
      assert.equal(live(msgType, content).type, read.type);
      assert.ok(read.hash);
      assert.equal(live(msgType, content).hash, read.hash, msgType);
    }
    assert.notEqual(live("webchat", "Chào bạn!").hash, live("webchat", "Chào bạn").hash);
  });

  test("a recall is no message, and names the one it removes", () => {
    const recall = { threadId: "t", isSelf: false, data: { msgId: "9", ts: T, msgType: "chat.undo", content: { deleteMsg: 1, globalMsgId: 5, cliMsgId: 6 } } };
    assert.equal(readReference(recall, "direct", hash), null);
    assert.equal(recalledId(recall), "5");
    assert.equal(recalledId({ data: { content: "deleteMsg" } }), null);
  });
});

describe("one message, sent twice by the phone", () => {
  test("same id: once. Same cliMsgId but another message: both", () => {
    const list: SyncedItem[] = [];
    const a = item({ msgId: null, cliMsgId: "dup", hash: "x", ts: T });
    addItems(list, [a, { ...a }, item({ msgId: null, cliMsgId: "dup", hash: "y", ts: T }), item({ msgId: "g", cliMsgId: "z" }), item({ msgId: "g", cliMsgId: "z" })]);
    assert.equal(list.length, 3);
  });

  test("the id that was missing the first time is filled in", () => {
    const first = item({ msgId: null, cliMsgId: "late" });
    const merged = mergeHistory(historyOf([thread("t", [first])]), historyOf([thread("t", [{ ...first, msgId: "now" }, item()])]));
    const items = merged.conversations.get("oneone/t")!.items;
    assert.deepEqual([items.length, items[0]!.msgId], [2, "now"]);
  });
});

test("the history by direction, chat and type: zero ids, repeated cliMsgId, unknown senders, errors by code", () => {
  const list = [
    thread("a", [
      item({ msgId: null }),
      item({ direction: "out", cliMsgId: "same" }),
      item({ direction: "out", cliMsgId: "same" }),
      item({ type: "photo", cliMsgId: null }),
    ]),
    thread(null, [item({ direction: "unknown", senderMissing: true })], { chat: "group" }),
  ];
  const errors = [{ partition: "p", code: 502 }, { partition: "q", code: 502 }, { partition: "r", code: 1 }];
  const { cells, ...totals } = describeHistory(historyOf(list, errors));
  assert.deepEqual(totals, { conversations: 2, threads_unresolved: 1, messages: 5, errors: [{ code: 502, count: 2 }, { code: 1, count: 1 }] });
  const zero = { msg_id_zero: 0, cli_msg_id_missing: 0, cli_msg_id_repeated: 0, sender_null: 0 };
  assert.deepEqual(cells, [
    { direction: "in", chat: "direct", type: "text", ...zero, messages: 1, msg_id_zero: 1 },
    { direction: "in", chat: "direct", type: "photo", ...zero, messages: 1, cli_msg_id_missing: 1 },
    { direction: "out", chat: "direct", type: "text", ...zero, messages: 2, cli_msg_id_repeated: 2 },
    { direction: "unknown", chat: "group", type: "text", ...zero, messages: 1, sender_null: 1 },
  ]);
});

describe("compare", () => {
  const counts = (c: ReturnType<typeof compare>) => [c.comparable, c.matched, c.by_msg_id, c.by_cli_msg_id, c.by_time_and_hash, c.not_found];

  test("by msgId, by a unique cliMsgId, by time and hash", () => {
    const [byId, byClient, byHash, gone] = [item(), item({ msgId: null }), item({ msgId: null, cliMsgId: null }), item()];
    const refs = [
      refOf(byId, "t", { cliMsgId: "other", hash: "other", type: "photo" }),
      refOf(byClient, "t", { msgId: "server", hash: "other", type: "photo" }),
      refOf(byHash, "t", { msgId: "s2", cliMsgId: "s3", ts: byHash.ts + 900 }),
      refOf(gone, "t"),
    ];
    const result = compare(historyOf([thread("t", [byId, byClient, byHash])]), refs, none);
    assert.deepEqual(counts(result), [4, 2, 1, 1, 1, 1]);
  });

  test("a cliMsgId that is not unique proves nothing, on either side", () => {
    const two = [item({ msgId: null, cliMsgId: "d" }), item({ msgId: null, cliMsgId: "d" })];
    assert.equal(compare(historyOf([thread("t", two)]), [refOf(two[0]!, "t", { msgId: "s", hash: null })], none).matched, 0);
    const one = item({ msgId: null, cliMsgId: "e" });
    const refs = [refOf(one, "t", { msgId: "s1", hash: null }), refOf(one, "t", { msgId: "s2", hash: null })];
    assert.equal(compare(historyOf([thread("t", [one])]), refs, none).matched, 0);
  });

  test("zero ids on both sides do not match each other", () => {
    const refs = [refOf(item(), "t", { msgId: null, cliMsgId: null })];
    assert.deepEqual(counts(compare(historyOf([thread("t", [item({ msgId: null, cliMsgId: null })])]), refs, none)), [1, 0, 0, 0, 0, 1]);
  });

  test("the same id with another text is reported", () => {
    const a = item();
    const result = compare(historyOf([thread("t", [a])]), [refOf(a, "t", { hash: "wrong" })], none);
    assert.deepEqual([result.matched, result.content_differs], [1, 1]);
  });

  test("what the phone need not have is left out, by reason; a missing conversation is not", () => {
    const failed = thread("f", [], { partition: "oneone/F" });
    const refs = [
      refOf(item({ ts: T - 31 * DAY }), "t"),
      refOf(item({ ts: T + DAY - 1_000 }), "t"),
      refOf(item({ msgId: "undone" }), "t"),
      refOf(item(), "f"),
      refOf(item(), "nowhere"),
    ];
    const result = compare(historyOf([thread("t", []), failed], [{ partition: "oneone/F", code: 502 }]), refs, new Set(["undone"]));
    assert.deepEqual(
      [result.references, result.out_of_range, result.recalled, result.failed_piece, result.comparable, result.thread_missing, result.not_found],
      [5, 2, 1, 1, 1, 1, 1],
    );
  });

  test("a message seen live and in old_messages counts once; cells add up", () => {
    const [a, b] = [item(), item({ direction: "out", type: "photo" })];
    const result = compare(historyOf([thread("t", [a, b])]), [refOf(a, "t"), refOf(a, "t"), refOf(b, "t")], none);
    assert.deepEqual(counts(result), [2, 2, 2, 2, 2, 0]);
    assert.deepEqual(result.cells.map((c) => [c.direction, c.chat, c.type, c.matched]), [["in", "direct", "text", 1], ["out", "direct", "photo", 1]]);
  });
});

test("live messages that never came are found with old_messages, inside the time the listener ran", () => {
  const [seen, lost, before] = [item(), item(), item({ ts: T - DAY })];
  const old = [seen, lost, before].map((i) => refOf(i, "t"));
  assert.deepEqual(missedLive([refOf(seen, "t")], old, { from: T - 60_000, to: T + DAY }), { expected: 2, missed: 1 });
});

describe("the four pass criteria", () => {
  const good: Evidence = {
    messages: 500,
    conversations: 10,
    threadsUnresolved: 0,
    checks: ["match", "match", "match"],
    comparison: { comparable: 200, matched: 199 },
    listener: { drops: 0, ended: false, expected: 0, missed: 0 },
    v2Silent: false,
  };
  const cases: [string, Partial<Evidence>, string, string][] = [
    ["all good", {}, "overall", "pass"],
    ["a conversation does not match", { checks: ["match", "mismatch", "match"] }, "history", "fail"],
    ["only two conversations to compare", { checks: ["match", "match"] }, "history", "inconclusive"],
    ["no history", { messages: 0, checks: [] }, "history", "inconclusive"],
    ["V2 does not answer", { messages: 0, checks: [], v2Silent: true }, "history", "fail"],
    ["exactly 99%", { comparison: { comparable: 100, matched: 99 } }, "ids", "pass"],
    ["just under 99%", { comparison: { comparable: 1_000, matched: 989 } }, "ids", "fail"],
    ["99 comparable, all matched", { comparison: { comparable: 99, matched: 99 } }, "ids", "inconclusive"],
    ["99 comparable, none matched", { comparison: { comparable: 99, matched: 0 } }, "ids", "inconclusive"],
    ["not compared", { comparison: null }, "ids", "inconclusive"],
    ["one thread without an id", { threadsUnresolved: 1 }, "threads", "fail"],
    ["no conversations", { conversations: 0 }, "threads", "inconclusive"],
    ["a drop, nothing lost", { listener: { drops: 1, ended: false, expected: 5, missed: 0 } }, "listener", "pass"],
    ["a drop, one lost", { listener: { drops: 1, ended: false, expected: 5, missed: 1 } }, "listener", "fail"],
    ["a drop, nothing to compare with", { listener: { drops: 1, ended: false, expected: 0, missed: 0 } }, "listener", "inconclusive"],
    ["the listener ended", { listener: { drops: 1, ended: true, expected: 5, missed: 0 } }, "listener", "fail"],
    ["not measured", { listener: null }, "listener", "inconclusive"],
  ];
  for (const [title, change, criterion, answer] of cases) {
    test(title, () => {
      const verdict = judge({ ...good, ...change });
      assert.equal(verdict[criterion as keyof typeof verdict], answer);
      assert.equal(verdict.overall, answer, "and so is the whole");
    });
  }
  test("a fail outweighs an open question", () => {
    assert.equal(judge({ ...good, comparison: null, threadsUnresolved: 1 }).overall, "fail");
  });
});

describe("what the user compares", () => {
  test("days are Vietnamese days", () => {
    assert.equal(new Date(startOfDay(Date.UTC(2026, 11, 20, 18), 0)).toISOString(), "2026-12-20T17:00:00.000Z");
    assert.equal(new Date(startOfDay(Date.UTC(2026, 11, 20, 16), 1)).toISOString(), "2026-12-18T17:00:00.000Z");
  });

  test("a day that is quick to count; recalled messages and system lines do not count", () => {
    const at = (day: number, count: number, over: Partial<SyncedItem> = {}) =>
      Array.from({ length: count }, (_, i) => item({ ts: T - day * DAY + i, ...over }));
    const items = [...at(0, 3), ...at(1, 200), ...at(2, 5), ...at(2, 4, { type: "deleted" }), ...at(3, 1), ...at(4, 1, { type: "other" })];
    assert.deepEqual(summarize(thread("t", items), "An"), { name: "An", chat: "direct", messages: 209, oldest: "2026-12-17", day: "2026-12-18", dayMessages: 5 });
    assert.equal(summarize(thread("t", at(0, 2, { type: "other" })), "An"), null);
  });

  test("three conversations with a name, a group among them, none with a lost piece", async () => {
    const make = (id: string, count: number, chat: "direct" | "group" = "direct") =>
      thread(id, Array.from({ length: count }, () => item()), { chat });
    const list = [make("a", 9), make("b", 8), make("c", 7), make("lost", 50), make("g", 1, "group"), make("noname", 40)];
    const history = historyOf(list, [{ partition: "oneone/lost", code: 502 }]);
    const shown = await pickConversations(history, async (cs) => new Map(cs.filter((c) => c.threadId !== "noname").map((c) => [c.threadId!, `N-${c.threadId}`])));
    assert.deepEqual(shown.map((s) => s.name), ["N-g", "N-a", "N-b"]);
    assert.deepEqual(await pickConversations(historyOf([]), async () => new Map()), []);
  });
});

test("photos: headers only, by age, no cookie, no redirect followed", async () => {
  const photo = (days: number, path: string) => item({ type: "photo", ts: T - days * DAY, photoUrl: `https://p.example/${path}` });
  const old = Array.from({ length: 40 }, (_, i) => photo(8 + i / 2, i % 2 ? "404" : "200"));
  const history = historyOf([thread("t", [photo(1, "200"), photo(2, "403"), photo(3, "405"), photo(4, "302"), photo(5, "boom"), ...old])]);
  const asked: [string, RequestInit][] = [];
  const get = (async (url: string, init: RequestInit) => {
    asked.push([url, init]);
    const code = url.split("/").pop()!;
    if (code === "boom") throw new Error("no network");
    if (code === "405" && init.method === "GET") return new Response("picture", { status: 200 });
    return new Response(null, { status: Number(code) });
  }) as typeof fetch;
  const [fresh, older] = await checkPhotos(history, get, new AbortController().signal, T);
  assert.deepEqual(fresh, { band: "under_7_days", known: 5, tried: 5, ok: 2, gone: 0, refused: 1, other: 1, failed: 1 });
  assert.deepEqual([older!.known, older!.tried, older!.ok + older!.gone], [40, 15, 15]);
  assert.ok(asked.every(([, init]) => init.headers === undefined && init.redirect === "manual"));
  assert.equal(asked.filter(([, init]) => init.method === "GET").length, 1);
});
