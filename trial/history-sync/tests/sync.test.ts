/** The sync, through the real `runSyncSession` of the pin, against a fake phone. */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createHasher } from "../src/history.ts";
import { syncHistory, type SyncOptions, type SyncProgress } from "../src/sync.ts";
import { createPhone, directLink, plainDecoder, type Behaviour, type PhoneConversation } from "./support/fake-phone.ts";

const NOW = Date.now();
const DAY = 24 * 3_600_000;
const FROM = NOW - 30 * DAY;
const conversation = (n: number, count = 2, group = false): PhoneConversation => ({
  id: `C${n}`,
  group,
  messages: Array.from({ length: count }, (_, i) => ({
    sender: i % 2 ? "ME" : `S${n}`,
    clientId: `${n}00${i}`,
    globalId: `${n}99${i}`,
    type: 0,
    ts: NOW - DAY - i * 60_000,
    content: `text ${n} ${i}`,
  })),
});
const many = (n: number) => Array.from({ length: n }, (_, i) => conversation(i + 1, 2, i % 5 === 0));

async function run(conversations: PhoneConversation[], script: Behaviour[] = [], extra: Partial<SyncOptions> = {}) {
  const phone = createPhone(conversations);
  phone.script.push(...script);
  const progress: SyncProgress[] = [];
  const downloads: RequestInit[] = [];
  const result = await syncHistory({
    source: {
      uid: "42",
      ctx: { cookie: { getCookieString: async () => "secret=cookie" }, userAgent: "t", options: { logging: false } } as never,
      listener: directLink(phone),
      zproto: plainDecoder(),
      fetch: ((url: string, init: RequestInit) => (downloads.push(init), phone.fetch(url, init))) as typeof fetch,
      resolveIds: async (ids) => Object.fromEntries(ids.filter((id) => id !== "S3").map((id) => [id, id === "ME" ? "42" : `real-${id}`])),
    },
    from: FROM,
    tempKey: null,
    waitMs: 0,
    hash: createHasher(),
    signal: new AbortController().signal,
    timeouts: { confirmMs: 60, batchMs: 60 },
    onProgress: (p) => progress.push(p),
    ...extra,
  });
  return { phone, progress, downloads, ...result };
}

describe("a sync that works", () => {
  test("list with the key, wait, then the messages without it", async () => {
    const { phone, report, history, progress } = await run(many(65), [], { tempKey: "KEY", waitMs: 30 });
    assert.deepEqual(phone.requests.map((r) => [r.req.type, r.tempKey, r.ussidx, r.req.queries.length]), [
      ["conversation", "KEY", 0, 1],
      ["message", "", 1, 30],
      ["message", "", 2, 30],
      ["message", "", 3, 5],
    ]);
    assert.deepEqual([report.withKey, report.list.error, report.messages?.error], [true, null, null]);
    assert.deepEqual([report.list.statuses, report.list.prompts, report.messages!.prompts], [[5], 0, 0]);
    assert.equal(history!.conversations.size, 65);
    assert.equal(phone.disposed.filter((d) => d.reason === 1).length, 4, "every request is released on the phone");
    assert.deepEqual([...new Set(progress.map((p) => p.phase).filter((p) => p !== "prompt"))], ["listing", "waiting", "fetching", "resolving"]);
  });

  test("ids become directions; what Zalo cannot resolve stays empty", async () => {
    const { history, report } = await run([conversation(1), conversation(3)]);
    const [first, third] = [history!.conversations.get("oneone/C1")!, history!.conversations.get("oneone/C3")!];
    assert.equal(first.threadId, "real-C1");
    assert.deepEqual(first.items.map((i) => [i.direction, i.senderMissing]), [["in", false], ["out", false]]);
    assert.deepEqual(third.items.map((i) => [i.direction, i.senderMissing]), [["unknown", true], ["out", false]]);
    assert.equal(report.unresolvedIds, 1);
  });

  test("the phone asking again after the wait is counted apart from the first time", async () => {
    const { report } = await run(many(3), ["ask", "ask"]);
    assert.deepEqual([report.list.prompts, report.messages!.prompts], [1, 1]);
    assert.deepEqual(report.list.statuses, [3, 4]);
  });

  test("the pieces are fetched without cookies", async () => {
    const { downloads } = await run(many(2));
    assert.ok(downloads.length > 0 && !JSON.stringify(downloads).includes("cookie"));
  });

  test("no text is kept", async () => {
    const { history } = await run(many(2));
    assert.ok(!JSON.stringify([...history!.conversations.values()]).includes("text 1"));
  });
});

describe("a sync that fails says how", () => {
  const cases: [Behaviour, string, number[]][] = [
    ["silent", "no_answer", []],
    ["asleep", "phone_asleep", [2]],
    ["stall", "stalled", [1]],
    ["ask_and_wait", "not_confirmed", [3]],
    ["refuse", "rejected", [3, 6]],
    ["busy", "phone_busy", [8]],
    ["refused_by_server", "refused", []],
  ];
  for (const [behaviour, error, statuses] of cases) {
    test(`${behaviour} -> ${error}`, async () => {
      const { report, history } = await run(many(2), [behaviour]);
      assert.equal(history, null);
      assert.deepEqual([report.list.error, report.list.statuses, report.messages], [error, statuses, null]);
    });
  }

  test("download and decoding are told apart", async () => {
    for (const [behaviour, error] of [["lost_download", "download"], ["garbage", "decode"]] as const) {
      const { report, history } = await run(many(2), ["ok", behaviour, behaviour]);
      assert.deepEqual([report.messages?.error, report.messages?.retried, history], [error, 1, null]);
    }
  });

  test("one lost request is asked again, and then a hole, not the end", async () => {
    const again = await run(many(65), ["ok", "ok", "stall", "ok"]);
    assert.deepEqual([again.report.messages!.error, again.report.messages!.retried, again.history!.errors], [null, 1, []]);
    const hole = await run(many(65), ["ok", "ok", "stall", "stall"]);
    assert.equal(hole.report.messages!.error, null);
    assert.equal(hole.history!.errors.length, 30);
    const dead = await run(many(95), ["ok", "ok", "stall", "stall", "stall", "stall"]);
    assert.deepEqual([dead.report.messages!.error, dead.history], ["stalled", null]);
  });

  test("pieces the phone could not send are listed with their code", async () => {
    const { history } = await run(many(3), ["ok", "partial"]);
    assert.deepEqual(history!.errors, [{ partition: "group/C1", code: 502 }]);
    assert.equal(history!.conversations.get("group/C1")!.items.length, 0);
    assert.equal(history!.conversations.get("oneone/C2")!.items.length, 2);
  });
});

describe("a stop", () => {
  for (const [when, script] of [["while the phone asks", ["ask_and_wait"]], ["while messages come", ["ok", "stall"]]] as [string, Behaviour[]][]) {
    test(`${when}: ends at once and releases the phone`, async () => {
      const stop = new AbortController();
      setTimeout(() => stop.abort(), 40);
      const startedAt = Date.now();
      const { report, history, phone } = await run(many(2), script, { signal: stop.signal, timeouts: { confirmMs: 10_000, batchMs: 10_000 } });
      assert.ok(Date.now() - startedAt < 1_000);
      assert.equal(history, null);
      assert.equal((report.messages ?? report.list).error, "stopped");
      assert.equal(phone.disposed.length, phone.requests.length);
    });
  }

  test("during the pause between list and messages", async () => {
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 30);
    const { report, phone } = await run(many(2), [], { signal: stop.signal, waitMs: 10_000 });
    assert.equal(report.messages!.error, "stopped");
    assert.equal(phone.requests.length, 1);
  });
});
