import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { KEY_MAX_AGE_MS, waitForKey, type ControlChannel, type ControlFrame } from "../src/key.ts";

const KEY = "SECRET-ONE-TIME-KEY";
const offer = (data: Record<string, unknown> = {}, age = 1_000, act = "transfer_after_login") => ({
  content: { act_type: "transfer_sync2", act, ts: Date.now() - age, data: { temp_key: KEY, pc: 0, imei: null, ...data } },
});

/** Queues as lists of pages; `live` frames come by themselves. */
function channel(queues: { "603_1"?: unknown[][]; "603_0"?: unknown[][] }, live: ControlFrame[] = []) {
  const handlers = new Set<(frame: ControlFrame) => void>();
  const pulls: string[] = [];
  const emit = (frame: ControlFrame) => handlers.forEach((handler) => handler(frame));
  const it: ControlChannel = {
    onControls: (handler) => (handlers.add(handler), () => void handlers.delete(handler)),
    pullControls(subCmd, lastId) {
      const queue = `603_${subCmd}` as const;
      pulls.push(`${queue} ${lastId}`);
      const pages = queues[queue] ?? [];
      const at = lastId === null ? 0 : Number(lastId);
      setTimeout(() => emit({ queue, body: { controls: pages[at] ?? [], more: at + 1 < pages.length ? 1 : 0, lastActionId: String(at + 1) } }), 1);
    },
  };
  live.forEach((frame) => setTimeout(() => emit(frame), 3));
  return { it, pulls, handlers };
}
const wait = (c: ReturnType<typeof channel>, ms = 60, signal = new AbortController().signal) => waitForKey(c.it, ms, signal);

describe("where the key comes from", () => {
  test("601/0, live", async () => {
    const c = channel({}, [{ queue: "601_0", body: { controls: [offer()] } }]);
    const { key, record } = await wait(c);
    assert.equal(key, KEY);
    assert.deepEqual([record.source, record.pc], ["601", 0]);
    assert.ok(record.age_ms! >= 1_000 && record.age_ms! < 2_000);
    assert.equal(c.handlers.size, 0);
  });

  for (const queue of ["603_1", "603_0"] as const) {
    test(`${queue}, when asked`, async () => {
      const c = channel({ [queue]: [[offer({}, 1, "transfer_status"), offer()]] });
      const { key, record } = await wait(c);
      assert.deepEqual([key, record.source], [KEY, queue]);
      assert.deepEqual(c.pulls.sort(), ["603_0 null", "603_1 null"]);
    });
  }

  test("on a later page of the queue; no page is asked for twice", async () => {
    const c = channel({ "603_1": [[], [], [offer()]] });
    const { key, record } = await wait(c);
    assert.equal(key, KEY);
    assert.equal(record.pages, 4);
    assert.equal(new Set(c.pulls).size, c.pulls.length);
  });

  test("nowhere: none, after the time is up", async () => {
    const { key, record } = await wait(channel({}), 40);
    assert.equal(key, null);
    assert.deepEqual([record.source, record.pc, record.age_ms], ["none", null, null]);
    assert.ok(record.waited_ms >= 39);
  });

  test("a queue whose cursor does not move does not loop", async () => {
    const c = channel({});
    c.it.pullControls = (subCmd, lastId) => {
      c.pulls.push(`${subCmd} ${lastId}`);
      setTimeout(() => c.handlers.forEach((h) => h({ queue: `603_${subCmd}`, body: { controls: [], more: 1, lastActionId: "7" } })), 1);
    };
    assert.equal((await wait(c, 40)).record.source, "none");
    assert.equal(c.pulls.length, 4);
  });
});

describe("which offers count", () => {
  test("too old, for the desktop app, without a key or broken: not used", async () => {
    const broken = { content: { act: "transfer_after_login", ts: Date.now(), data: "{not json" } };
    const c = channel({ "603_1": [[offer({}, KEY_MAX_AGE_MS + 5_000), offer({ pc: 1 }), offer({ temp_key: "" }), broken, null, {}]] });
    const { key, record } = await wait(c, 40);
    assert.equal(key, null);
    assert.deepEqual([record.source, record.unusable_offers], ["none", 2]);
  });

  test("data as text is read too", async () => {
    const control = { content: { act: "transfer_after_login", data: JSON.stringify({ temp_key: KEY, pc: 0 }) } };
    const { key, record } = await wait(channel({ "603_0": [[control]] }));
    assert.deepEqual([key, record.age_ms], [KEY, null]);
  });

  test("the record never holds the key", async () => {
    const { record } = await wait(channel({ "603_1": [[offer()]] }));
    assert.ok(!JSON.stringify(record).includes(KEY));
  });

  test("a stop ends the wait at once", async () => {
    const stop = new AbortController();
    const waiting = wait(channel({}), 60_000, stop.signal);
    stop.abort();
    assert.equal((await waiting).record.source, "none");
    assert.equal((await wait(channel({}), 60_000, AbortSignal.abort())).key, null);
  });
});
