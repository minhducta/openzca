// The history sync itself: the real session code of the vendored zca-js against a fake phone. Nothing leaves the
// machine.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, describe, test } from "node:test";
import { createZaloClient } from "../src/lib/client.js";
import type { HistoryReference } from "../src/lib/history-sync/reference.js";
import {
  checkHistorySyncRequest,
  HistorySyncError,
  syncHistory,
  type HistoryConversation,
  type HistorySyncOptions,
  type HistorySyncState,
} from "../src/lib/history-sync/sync.js";
import { hashText, normalizeText } from "../src/lib/history-sync/text.js";
import { createPhone, directLink, plainDecoder, type Behaviour, type PhoneConversation, type PhoneOptions } from "./helpers/fake-phone.js";
import { createStubSocket, createStubZalo } from "./helpers/stub-zalo.js";

const NOW = Date.now();
const DAY = 24 * 3_600_000;
const KEY = "ab".repeat(32);
const MARKER = "MARKER-do-not-leak";

const conversation = (n: number, count = 2, group = false): PhoneConversation => ({
  id: `C${n}`,
  group,
  messages: Array.from({ length: count }, (_, i) => ({
    sender: i % 2 ? "ME" : `S${n}`,
    clientId: `${n}00${i}`,
    globalId: `${n}99${i}`,
    type: 0,
    ts: NOW - DAY - i * 60_000,
    content: `${MARKER} ${n} ${i}`,
  })),
});
const many = (n: number) => Array.from({ length: n }, (_, i) => conversation(i + 1, 2, i % 5 === 0));
const threadsOf = (conversations: PhoneConversation[]) => conversations.map((c) => `real-${c.id}`);

type Extra = Partial<Omit<HistorySyncOptions, "source">> & { phone?: Partial<PhoneOptions>; source?: Partial<HistorySyncOptions["source"]> };

async function run(conversations: PhoneConversation[], script: Behaviour[] = [], extra: Extra = {}) {
  const { phone: phoneOptions, source, ...options } = extra;
  const phone = createPhone({ conversations, script, ...phoneOptions });
  const states: HistorySyncState[] = [];
  const items: HistoryReference[] = [];
  const found = new Map<string, HistoryConversation>();
  const downloads: unknown[] = [];
  let error: string | null = null;
  await syncHistory({
    fromMs: NOW - 30 * DAY,
    hashKey: KEY,
    threadIds: threadsOf(conversations),
    signal: new AbortController().signal,
    timeouts: { confirmMs: 60, batchMs: 60 },
    sink: {
      state: (state) => states.push(state),
      conversations: (list) => list.forEach((c) => found.set(c.threadId, structuredClone(c))),
      items: (page) => items.push(...page),
    },
    source: {
      uid: "42",
      ctx: {
        cookie: { getCookieString: async () => "secret=cookie" },
        userAgent: "t",
        options: { logging: false, polyfill: ((url: string, init: RequestInit) => (downloads.push(init), phone.fetch(url, init))) as typeof fetch },
      } as never,
      listener: directLink(phone) as never,
      loadDecoder: async () => plainDecoder(),
      resolveIds: (ids) => phone.resolveIds(ids, "42"),
      ...source,
    },
    ...options,
  }).catch((caught) => {
    assert.ok(caught instanceof HistorySyncError, String(caught));
    error = caught.code;
  });
  return { phone, states, items, found, downloads, error };
}

test("text: the vectors shared with zalo-bot-hub", () => {
  const vectors = JSON.parse(readFileSync(new URL("./fixtures/history-text-vectors.json", import.meta.url), "utf8"));
  assert.ok(vectors.cases.length > 15);
  for (const { name, text, normalized, hash } of vectors.cases) {
    assert.equal(normalizeText(text), normalized, name);
    assert.equal(hashText(text, Buffer.from(vectors.key, "hex")), hash, name);
  }
});

test("requests are checked", () => {
  const good = { fromMs: NOW - DAY, hashKey: KEY, threadIds: ["1"] };
  assert.equal(checkHistorySyncRequest(good), null);
  assert.equal(checkHistorySyncRequest({ ...good, fromMs: Date.now() - 90 * DAY }), null);
  for (const [bad, field] of [
    [{ fromMs: Date.now() - 91 * DAY }, "fromMs"], [{ fromMs: Date.now() + DAY }, "fromMs"], [{ fromMs: "1" }, "fromMs"],
    [{ hashKey: "ab" }, "hashKey"], [{ hashKey: undefined }, "hashKey"],
    [{ threadIds: undefined }, "threadIds"], [{ threadIds: [] }, "threadIds"], [{ threadIds: [1] }, "threadIds"],
    [{ threadIds: ["a b"] }, "threadIds"], [{ threadIds: Array(2_001).fill("1") }, "threadIds"],
  ] as const) {
    assert.match(checkHistorySyncRequest({ ...good, ...bad }) ?? "", new RegExp(field));
  }
});

describe("a sync that works", () => {
  test("only the wanted conversations are requested, 30 at a time", async () => {
    const all = many(80);
    const wanted = all.slice(0, 65);
    const { phone, error, found, items, states } = await run(all, [], { threadIds: threadsOf(wanted) });
    assert.equal(error, null);
    assert.deepEqual(phone.requests.map((r) => [r.req.type, r.tempKey, r.ussidx, r.req.queries.length]), [
      ["conversation", "", 0, 1], ["message", "", 1, 30], ["message", "", 2, 30], ["message", "", 3, 5],
    ]);
    const asked = phone.requests.slice(1).flatMap((r) => r.req.queries.map((q) => q.partition.split("/")[1]));
    assert.deepEqual(asked.sort(), wanted.map((c) => c.id).sort());
    assert.deepEqual([...found.keys()].sort(), threadsOf(wanted).sort());
    assert.equal(items.length, 130);
    assert.deepEqual(phone.disposed.map((d) => d.reason), [1, 1, 1, 1], "every request is released on the phone");
    const last = states.at(-1)!;
    assert.deepEqual(
      [last.phase, last.device, last.decoderSha256, last.listed, last.messages],
      ["fetching", "active", "fake-decoder-sha256", 80, 130],
    );
    assert.ok(last.listedAt! >= NOW);
  });

  test("a reference has ids, direction, kind and hash, never the text", async () => {
    const talk = conversation(1, 0, true);
    const ts = NOW - DAY;
    talk.messages = [
      { sender: "S1", clientId: 11, globalId: 21, type: 0, ts, content: MARKER },
      { sender: "ME", clientId: 12, globalId: 0, type: 0, ts: ts + 1, content: `  ${MARKER}\r\n` },
      { sender: "S1", clientId: 13, globalId: 23, type: 2, ts: ts + 2, content: MARKER, href: "https://photo.example/1" },
      { sender: "S1", clientId: 14, globalId: 24, type: 2, ts: ts + 3, content: `{"href":"https://photo.example/2","title":"${MARKER}"}` },
      { sender: "S1", clientId: 15, globalId: 25, type: 2, ts: ts + 4, content: MARKER, href: "file:///etc/passwd" },
      { sender: "gone1", clientId: 0, globalId: 26, type: 36, ts: ts + 5, content: MARKER },
      { sender: "S1", clientId: 17, globalId: 27, type: 77, ts: ts + 6, content: MARKER, href: "https://file.example/3" },
    ];
    const { items, states, found } = await run([talk]);
    const base = { threadId: "real-C1", chat: "group", recalled: false, textHash: null, photoUrl: null };
    const textHash = hashText(MARKER, Buffer.from(KEY, "hex"));
    assert.deepEqual(items, [
      { ...base, msgId: "21", cliMsgId: "11", ts, type: "text", textHash, direction: "in" },
      { ...base, msgId: null, cliMsgId: "12", ts: ts + 1, type: "text", textHash, direction: "out" },
      { ...base, msgId: "23", cliMsgId: "13", ts: ts + 2, type: "photo", photoUrl: "https://photo.example/1", direction: "in" },
      { ...base, msgId: "24", cliMsgId: "14", ts: ts + 3, type: "photo", photoUrl: "https://photo.example/2", direction: "in" },
      { ...base, msgId: "25", cliMsgId: "15", ts: ts + 4, type: "photo", direction: "in" },
      { ...base, msgId: "26", cliMsgId: null, ts: ts + 5, type: "deleted", recalled: true, direction: "unknown" },
      { ...base, msgId: "27", cliMsgId: "17", ts: ts + 6, type: "other", direction: "in" },
    ]);
    assert.equal(states.at(-1)!.unknownSenders, 1);
    assert.ok(!JSON.stringify([items, states, [...found]]).includes(MARKER));
  });

  test("a message sent twice counts once; two that share only a client id both stay", async () => {
    const talk = conversation(1, 0);
    const message = { sender: "S1", type: 0, ts: NOW - DAY, content: "x" };
    talk.messages = [
      { ...message, clientId: 5, globalId: 0 }, { ...message, clientId: 5, globalId: 50 }, { ...message, clientId: 5, globalId: 50 },
      { ...message, clientId: 5, globalId: 51 }, { ...message, clientId: 5, globalId: 0, content: "y" },
    ];
    const { items } = await run([talk]);
    assert.deepEqual(items.map((i) => i.msgId), ["50", "51", null]);
  });

  test("a listed conversation Zalo gives no id for is counted", async () => {
    const { states, found } = await run([conversation(1), { ...conversation(2), id: "gone2" }]);
    assert.deepEqual([states.at(-1)!.listed, states.at(-1)!.unresolved, found.size], [2, 1, 1]);
  });

  test("none of the wanted conversations on the phone: ends well, asks for no message", async () => {
    const { error, phone, items } = await run(many(3), [], { threadIds: ["other"] });
    assert.deepEqual([error, phone.requests.length, items.length], [null, 1, 0]);
  });

  test("the pieces are fetched without cookies", async () => {
    const { downloads } = await run(many(2));
    assert.ok(downloads.length > 0 && !JSON.stringify(downloads).includes("cookie"));
  });

  test("decrypting and decoding give the event loop its turn after each piece", async () => {
    let turns = 0;
    let ticking = true;
    const tick = () => void (turns++, ticking && setImmediate(tick));
    setImmediate(tick);
    const seen: number[] = [];
    const decoder = plainDecoder();
    const decryptMessage = decoder.decryptMessage.bind(decoder);
    const decoded: number[] = [];
    try {
      const { error, items } = await run([conversation(1, 60)], [], {
        phone: { messagesPerChunk: 5 },
        source: { loadDecoder: async () => ({ ...decoder, decryptMessage: (...args) => (seen.push(turns), decryptMessage(...args)) }) },
        sink: { state: (s) => decoded.push(s.messages && turns), conversations: () => undefined, items: () => undefined },
      });
      assert.deepEqual([error, items.length], [null, 0]);
    } finally {
      ticking = false;
    }
    assert.equal(seen.length, 12);
    assert.equal(new Set(seen).size, 12, "a turn between any two decrypted pieces");
    assert.ok(new Set(decoded.filter(Boolean)).size >= 12, "a turn between any two decoded pieces");
  });
});

describe("a sync that fails says how, and is no partial result", () => {
  for (const [behaviour, code, device] of [
    ["silent", "no_answer", null], ["asleep", "phone_asleep", "asleep"], ["stall", "stalled", "active"],
    ["ask_and_wait", "not_confirmed", "waiting_confirm"], ["refuse", "rejected", "rejected"], ["busy", "phone_busy", "busy"],
    ["cancel", "phone_cancelled", "cancelled"], ["refused_by_server", "refused", null], ["list_error", "incomplete_list", "active"],
  ] as [Behaviour, string, string | null][]) {
    test(`${behaviour} -> ${code}`, async () => {
      const { error, states, phone } = await run(many(2), [behaviour]);
      assert.deepEqual([error, states.at(-1)!.device, phone.requests.length], [code, device, 1]);
      assert.equal(phone.disposed.length, 1, "the phone is told");
    });
  }

  test("a request that fails is asked again once, unless somebody said no", async () => {
    for (const [behaviour, code, requests] of [
      ["lost_download", "download", 3], ["http_link", "download", 3], ["garbage", "decode", 3], ["refuse", "rejected", 2],
    ] as const) {
      const { error, phone } = await run(many(2), ["ok", behaviour, behaviour]);
      assert.deepEqual([error, phone.requests.length], [code, requests]);
    }
    assert.equal((await run(many(2), ["ok", "stall", "ok"])).error, null);
  });

  test("one lost request is a hole that is named, two in a row are the end", async () => {
    const hole = await run(many(65), ["ok", "ok", "stall", "stall"]);
    assert.equal(hole.error, null);
    assert.equal([...hole.found.values()].filter((c) => c.errors.includes(-1) && c.messages === 0).length, 30);
    const dead = await run(many(95), ["ok", "ok", "stall", "stall", "stall", "stall"]);
    assert.equal(dead.error, "stalled");
  });

  test("pieces the phone could not send are listed with their code", async () => {
    const { found } = await run(many(3), ["ok", "partial"]);
    assert.deepEqual([...found.values()].map((c) => [c.threadId, c.messages, c.errors]), [
      ["real-C1", 0, [502]], ["real-C2", 2, []], ["real-C3", 2, []],
    ]);
    const nameless = await run(many(2), ["ok", "nameless_error"]);
    assert.deepEqual([...nameless.found.values()].map((c) => c.errors), [[502], [502]]);
  });

  test("too many messages, no decoder, no ids", async () => {
    assert.equal((await run([conversation(1, 11)], [], { maxMessages: 10 })).error, "too_many_messages");
    assert.equal((await run([conversation(1, 10)], [], { maxMessages: 10 })).error, null);
    const noDecoder = await run(many(1), [], { source: { loadDecoder: () => Promise.reject(new Error(MARKER)) } });
    assert.deepEqual([noDecoder.error, noDecoder.phone.requests.length], ["decoder", 0]);
    assert.equal((await run(many(1), [], { source: { resolveIds: () => Promise.reject(new Error(MARKER)) } })).error, "id_lookup");
  });
});

for (const [when, script] of [["while the phone asks", ["ask_and_wait"]], ["while messages come", ["ok", "stall"]]] as [string, Behaviour[]][]) {
  test(`a stop ${when} ends at once and tells the phone`, async () => {
    const stop = new AbortController();
    setTimeout(() => stop.abort(new HistorySyncError("listener_restart")), 40);
    const startedAt = Date.now();
    const { error, phone } = await run(many(2), script, { signal: stop.signal, timeouts: { confirmMs: 10_000, batchMs: 10_000 } });
    assert.ok(Date.now() - startedAt < 1_000);
    assert.equal(error, "listener_restart");
    assert.equal(phone.disposed.length, phone.requests.length);
  });
}

describe("over the real listener and a WebSocket", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  async function connect() {
    const phone = createPhone({ conversations: many(3), delayMs: 20 });
    const control = (act: string, data: Record<string, unknown>) =>
      socket.push(601, 0, { controls: [{ content: { act_type: "transfer_sync2", act, data } }] });
    const socket = await createStubSocket((cmd, data) => phone.frame(cmd, data, control));
    globalThis.fetch = createStubZalo({ wsUrl: socket.url }).fetch;
    const cookie = [{ key: "zpw_sek", value: "fake", domain: "chat.zalo.me", path: "/" }];
    const api = await createZaloClient().login({ imei: "i", userAgent: "a", cookie } as never);
    const live: string[] = [];
    api.listener.on("message", (message) => live.push(message.data.msgId));
    api.listener.on("error", () => undefined);
    await new Promise<void>((resolve) => {
      api.listener.once("cipher_key", () => resolve());
      api.listener.start();
    });
    const context = api.getContext() as { options: object };
    const source = { listener: api.listener as never, ctx: { ...context, options: { ...context.options, polyfill: phone.fetch } } as never };
    return { phone, socket, api, live, source };
  }

  test("the sync works, and live messages arrive in the middle of it", async () => {
    const { phone, socket, api, live, source } = await connect();
    try {
      let pushed = false;
      const items: unknown[] = [];
      const { error } = await run(many(3), [], {
        source: { ...source, resolveIds: (ids) => phone.resolveIds(ids, "42") },
        timeouts: { confirmMs: 5_000, batchMs: 5_000 },
        sink: {
          state: ({ phase }) => {
            if (phase !== "fetching" || pushed) return;
            pushed = true;
            socket.push(501, 0, { msgs: [{ msgId: "live-1", uidFrom: "2", idTo: "0", content: "x", ts: "1" }] });
          },
          conversations: () => undefined,
          items: (page) => items.push(...page),
        },
      });
      assert.deepEqual([error, items.length, live], [null, 6, ["live-1"]]);
      api.listener.stop();
    } finally {
      await socket.close();
    }
  });
});
