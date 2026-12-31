/** Part B from the first form to the verdict: real zca-js, real WebSocket, a stub for Zalo and a fake phone. */
import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { startOfDay } from "../src/conversations.ts";
import { runScan } from "../src/login.ts";
import { createRecorder } from "../src/results.ts";
import { openSession } from "../src/session.ts";
import type { ActionError } from "../src/setup.ts";
import type { LoginKind } from "../src/steps-b.ts";
import { createTrialB, MAX_SCANS_PER_STEP, type Timings } from "../src/trial-b.ts";
import { newContext } from "../src/zca.ts";
import { createPhone, plainDecoder, type PhoneConversation, type PhoneMessage } from "./support/fake-phone.ts";
import { ACCOUNT, FAST, HUB, listenToOutput, until } from "./support/helpers.ts";
import { createStubAccount, type AccountOptions, type RawMessage } from "./support/stub-account.ts";

const UID = "1000000000000000001";
const DAY = 24 * 3_600_000;
const TIMINGS: Timings = { idleMs: 60_000, keyMs: 150, waitMs: 20, oldPageMs: 300, sync: { confirmMs: 250, batchMs: 250 } };
const KEY = "MARKER-ONE-TIME-KEY";
const WEB_OFFER = { temp_key: KEY, pc: 0, imei: null };

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

/** Three people and a group with `count` messages each, some of them mine, over the last days. */
function world(count = 40) {
  // Yesterday noon and before, so that no test runs over a day's edge.
  const noon = startOfDay(Date.now(), 1) + DAY / 2;
  const threads = [1, 2, 3, 4].map((n) => ({ noised: `MARKER-NOISED-${n}`, real: `500000000000000000${n}`, group: n === 4 }));
  const conversations: PhoneConversation[] = threads.map(({ noised, group }, t) => ({
    id: noised,
    group,
    messages: Array.from({ length: count }, (_, i): PhoneMessage => ({
      sender: i % 3 === 0 ? "MARKER-NOISED-ME" : group ? "MARKER-NOISED-1" : noised,
      clientId: `17${t}0000${1000 + i}`,
      globalId: `78${t}0000${1000 + i}`,
      type: i % 10 === 9 ? 3 : 0,
      ts: noon - i * 3_600_000,
      content: i % 10 === 9 ? "" : `MARKER-TEXT-${t}-${i}`,
      href: i % 10 === 9 ? `https://photos.example/MARKER-${t}-${i}.jpg` : undefined,
    })),
  }));
  const ids = { "MARKER-NOISED-ME": UID, ...Object.fromEntries(threads.map((t) => [t.noised, t.real])) };
  const names = Object.fromEntries(threads.map((t) => [t.real, `MARKER-NAME-${t.real.at(-1)}`]));
  /** The same message as Zalo's servers send it. */
  const raw = (t: number, m: PhoneMessage): RawMessage => {
    const mine = m.sender === "MARKER-NOISED-ME";
    const thread = threads[t]!;
    return {
      msgId: String(m.globalId),
      cliMsgId: String(m.clientId),
      ts: String(m.ts),
      msgType: m.type === 3 ? "chat.photo" : "webchat",
      content: m.type === 3 ? { href: m.href } : m.content,
      uidFrom: mine ? "0" : thread.group ? threads[0]!.real : thread.real,
      idTo: thread.group || mine ? thread.real : "0",
    };
  };
  const pages = (ts: number[]) =>
    ts
      .flatMap((t) => conversations[t]!.messages.map((m) => raw(t, m)))
      .sort((a, b) => Number(b.ts) - Number(a.ts))
      .reduce<RawMessage[][]>((all, m, i) => (i % 50 ? all.at(-1)!.push(m) : all.push([m]), all), []);
  return { conversations, ids, names, raw, old: { direct: pages([0, 1, 2]), group: pages([3]) } };
}

type SetupOptions = Partial<AccountOptions> & {
  loginKind?: LoginKind;
  timings?: Partial<Timings>;
  hubUids?: string[];
  world?: ReturnType<typeof world>;
  loadDecoder?: () => Promise<ReturnType<typeof plainDecoder>>;
};

async function setup(options: SetupOptions = {}) {
  const w = options.world ?? world();
  const phone = createPhone(w.conversations);
  phone.usual = "ask";
  const account = await createStubAccount({ uid: UID, phone, ids: w.ids, names: w.names, old: w.old, ...options });
  const lines: Record<string, any>[] = [];
  const egress = { fetch: account.fetch, agent: undefined } as never;
  const trial = createTrialB({
    record: createRecorder((line) => lines.push(JSON.parse(line))),
    hubNames: [HUB],
    loginKind: options.loginKind ?? "K3",
    timings: { ...TIMINGS, ...options.timings },
    fetch: account.fetch,
    loadDecoder: options.loadDecoder ?? (async () => plainDecoder()),
    scan: async (scanOptions) => {
      const ctx = newContext(egress, scanOptions.kind.userAgent);
      const record = await runScan({ ...scanOptions, ctx, keepSession: true, limits: FAST });
      return {
        record,
        open: (signal) =>
          openSession({ ctx, confirmUrl: null, egress, signal, isHubUid: (uid) => (options.hubUids ?? []).includes(uid), connectMs: 1_000 }),
      };
    },
  });
  closers.push(() => account.close(), () => trial.shutdown(3_000));
  const view = () => trial.view();
  const idle = () => until(() => !view().job && !view().closing, 10_000);
  const act = async (input: Record<string, unknown>) => {
    trial.act(input);
    await idle();
    return view();
  };
  const begin = (name = ACCOUNT) => trial.act({ type: "setup", phone: "iphone", version: "", name });
  const agree = () => {
    account.stub.phone.scan();
    account.stub.phone.confirm();
  };
  const login = async () => {
    agree();
    return act({ type: "start" });
  };
  const of = (event: string) => lines.filter((l) => l.event === event);
  return { ...account, w, phoneSync: phone, trial, lines, of, view, act, begin, agree, login, idle };
}
type Trial = Awaited<ReturnType<typeof setup>>;

const refuses = (run: () => void, code: ActionError) => assert.throws(run, (error: { code?: string }) => error.code === code);

/** The user replies on the phone: it arrives live, and the phone has it in its history. */
function reply(t: Trial, id: number) {
  const thread = t.w.conversations[0]!;
  const m: PhoneMessage = { sender: "MARKER-NOISED-ME", clientId: `99000${id}`, globalId: `88000${id}`, type: 0, ts: Date.now() - 20_000, content: `MARKER-REPLY-${id}` };
  thread.messages.push(m);
  t.push(501, 0, { msgs: [t.w.raw(0, m)] });
}

async function finish(t: Trial) {
  await t.act({ type: "logout" });
  assert.equal(t.stub.sessions.size, 0);
  t.trial.act({ type: "finish", gone: "yes" });
  return t.of("verdict")[0]!;
}

describe("the whole walk", () => {
  test("with the box: B1 to B5, everything passes", async () => {
    const t = await setup({ offer: { on: "603_1", data: WEB_OFFER, ts: Date.now() - 2_000 } });
    t.begin();
    let view = await t.login();
    assert.deepEqual([view.step, view.problem, view.fetched], ["B1", null, { conversations: 4, messages: 160 }]);
    assert.deepEqual([t.of("key")[0]!.source, t.of("key")[0]!.pc], ["603_1", 0]);
    assert.ok(t.of("key")[0]!.age_ms >= 2_000);
    const [list, messages] = t.of("sync");
    assert.deepEqual([list!.stage, list!.with_key, list!.prompts, list!.statuses], ["list", true, 0, [5]]);
    assert.deepEqual([messages!.stage, messages!.prompts], ["messages", 1], "whether the phone asks again after the pause");

    view = await t.act({ type: "next" });
    assert.equal(view.step, "B2");
    reply(t, 1);
    reply(t, 2);
    await until(() => t.view().live.out === 2);
    view = await t.act({ type: "resync" });
    const [live] = t.of("match");
    assert.deepEqual([live!.source, live!.comparable, live!.by_msg_id, live!.by_cli_msg_id, live!.by_time_and_hash], ["live", 2, 2, 2, 2]);
    const recent = t.phoneSync.requests.filter((r) => r.req.type === "conversation")[1]!;
    assert.ok(recent.req.queries[0]!.from > Date.now() - 2 * DAY, "the second list asks only for what is new");

    view = await t.act({ type: "next" });
    assert.equal(view.step, "B3");
    view = await t.act({ type: "check" });
    assert.equal(view.shown!.length, 3);
    assert.ok(view.shown!.every((s) => /^MARKER-NAME-\d$/.test(s.name) && s.dayMessages >= 1 && /^\d{4}-\d\d-\d\d$/.test(s.day)));
    assert.ok(!JSON.stringify(view).includes("MARKER-TEXT"), "no message text on the page");
    assert.deepEqual(t.of("photos").map((p) => [p.band, p.known, p.gone]), [["under_7_days", 16, 15], ["7_to_30_days", 0, 0]]);
    refuses(() => t.trial.act({ type: "checks", answers: ["match"] }), "answers_missing");
    refuses(() => t.trial.act({ type: "checks", answers: ["match", "match", "maybe"] }), "answers_missing");
    view = await t.act({ type: "checks", answers: ["match", "match", "match"] });

    assert.equal(view.step, "B4");
    view = await t.login();
    assert.equal(t.of("logout").length, 1, "the first session is logged out before the second login");
    assert.equal(t.stub.sessions.size, 1);
    const last = t.of("sync").filter((s) => s.step === "B4");
    assert.deepEqual(last.map((s) => [s.stage, s.with_key, s.prompts]), [["list", false, 1], ["messages", false, 1]]);

    view = await t.act({ type: "next" });
    assert.equal(view.step, "B5");
    refuses(() => t.trial.act({ type: "finish", gone: "yes" }), "not_now");
    const verdict = await finish(t);
    assert.deepEqual(
      [verdict.history, verdict.ids, verdict.threads, verdict.listener, verdict.overall],
      ["pass", "pass", "pass", "pass", "pass"],
    );
    assert.deepEqual([verdict.comparable, verdict.matched, verdict.with_box, verdict.without_box, verdict.device_gone], [162, 162, true, true, "yes"]);
    assert.ok(t.lines.every((l) => l.refused_fields === undefined), JSON.stringify(t.lines.filter((l) => l.refused_fields)));
  });

  for (const on of ["601", "603_0"] as const) {
    test(`the key by ${on}`, async () => {
      const t = await setup({ offer: { on, data: WEB_OFFER } });
      t.begin();
      await t.login();
      assert.equal(t.of("key")[0]!.source, on);
      assert.equal(t.phoneSync.requests[0]!.tempKey, KEY);
    });
  }
});

describe("the key does not come", () => {
  test("the user is asked: scan again, or go on without it", async () => {
    const t = await setup();
    t.begin();
    let view = await t.login();
    assert.deepEqual([view.keyMissing, view.loggedIn, t.of("key")[0]!.source], [true, true, "none"]);
    assert.equal(t.phoneSync.requests.length, 0);
    view = await t.login();
    assert.deepEqual([view.keyMissing, t.stub.sessions.size], [true, 1]);
    view = await t.act({ type: "resync" });
    assert.deepEqual([view.keyMissing, view.fetched?.messages], [false, 160]);
    assert.equal(t.of("sync")[0]!.with_key, false);
  });
});

describe("fallbacks", () => {
  /** B4 is the main step: its history goes through B2 and B3 to the verdict. */
  async function restOfFallback(t: Trial) {
    assert.deepEqual(t.view().steps.map((s) => s.id), ["B4", "B2", "B3", "B5"]);
    assert.equal((await t.act({ type: "next" })).step, "B2");
    assert.equal((await t.act({ type: "skip" })).step, "B3");
    await t.act({ type: "check" });
    assert.equal((await t.act({ type: "checks", answers: ["match", "match", "match"] })).step, "B5");
    return finish(t);
  }

  test("no box to tick: K1 from the first scan, B4 replaces B1", async () => {
    const t = await setup({ loginKind: "none" });
    t.begin();
    assert.deepEqual([t.view().step, t.view().fallback, t.view().kind], ["B4", "no_box", "K1"]);
    await t.login();
    assert.deepEqual([t.of("scan").map((l) => l.kind), t.of("sync")[0]!.with_key], [["K1"], false]);
    // What went out, not only what was recorded. login-parity.test.ts compares K1 with zca-js 2.2.0 in full.
    const generate = t.stub.requests.filter((r) => r.url.endsWith("/qr/generate"));
    assert.deepEqual(generate.map((r) => new URLSearchParams(r.body).get("continue")), ["https://zalo.me/pc"]);
    assert.ok(t.stub.paths().some((p) => p.endsWith("/verify-client")));
    const verdict = await restOfFallback(t);
    assert.deepEqual([verdict.overall, verdict.with_box, verdict.without_box], ["pass", false, true]);
    assert.deepEqual([t.of("scan").length, t.of("fallback").length], [1, 0]);
  });

  test("K3 stops at the trusted-device flow: K1 logs in, without the box", async () => {
    const t = await setup();
    t.begin();
    t.stub.phone.askSecondScan({ new_qr_supported: true });
    const view = await t.act({ type: "start" });
    assert.deepEqual([view.step, view.fallback, view.kind], ["B4", "cannot_log_in", "K1"]);
    assert.deepEqual(t.of("fallback").map((l) => [l.reason, l.login_kind]), [["cannot_log_in", "K1"]]);
    await t.login();
    assert.deepEqual(t.of("scan").map((l) => l.kind), ["K3", "K1"]);
    assert.equal((await restOfFallback(t)).overall, "pass");
  });

  test("no box, and K1 stops at the trusted-device flow: told at once, a retry can still work", async () => {
    const t = await setup({ loginKind: "none" });
    t.begin();
    t.stub.phone.askSecondScan({ new_qr_supported: true });
    let view = await t.act({ type: "start" });
    assert.deepEqual([view.step, view.kind, view.loginStuck], ["B4", "K1", true]);
    view = await t.login();
    assert.deepEqual([view.loginStuck, view.problem, view.fetched?.messages], [false, null, 160]);
    assert.equal((await restOfFallback(t)).overall, "pass");
    assert.ok(t.of("scan").every((l) => l.kind === "K1"));
  });

  test("no box, and K1 keeps failing: told after two, tries are limited, the way out is the end", async () => {
    const t = await setup({ loginKind: "none", fails: "login" });
    t.begin();
    assert.equal((await t.login()).loginStuck, false);
    for (let i = 1; i < MAX_SCANS_PER_STEP; i++) {
      const view = await t.login();
      assert.deepEqual([view.step, view.kind, view.loginStuck, view.scansLeft], ["B4", "K1", true, MAX_SCANS_PER_STEP - 1 - i]);
    }
    refuses(() => t.trial.act({ type: "start" }), "too_many_scans");
    assert.equal((await t.act({ type: "skip" })).step, "B5");
    assert.equal((await finish(t)).overall, "inconclusive");
  });

  test("B1 failed, then K3 cannot log in for B4: K1, and the first reason stays", async () => {
    const t = await setup();
    t.begin();
    await t.act({ type: "skip" });
    t.stub.phone.askSecondScan({ new_qr_supported: true });
    const view = await t.act({ type: "start" });
    assert.deepEqual([view.step, view.kind, view.fallback, view.loginStuck], ["B4", "K1", "b1_failed", false]);
    assert.deepEqual(t.of("fallback").map((l) => l.reason), ["b1_failed", "cannot_log_in"]);
  });

  test("K3 fails twice after the confirm: K1 as well", async () => {
    const t = await setup({ fails: "login" });
    t.begin();
    assert.deepEqual([(await t.login()).kind, t.view().problem?.type], ["K3", "scan"]);
    assert.deepEqual([(await t.login()).kind, t.view().step], ["K1", "B4"]);
    assert.equal(t.stub.sessions.size, 0);
  });

  test("B1 cannot fetch: the user moves on to B4", async () => {
    const t = await setup({ offer: { on: "603_1", data: WEB_OFFER } });
    t.phoneSync.script.push("refuse");
    t.begin();
    let view = await t.login();
    assert.deepEqual(view.problem, { type: "sync", error: "rejected" });
    view = await t.act({ type: "next" });
    assert.deepEqual([view.step, view.fallback], ["B4", "b1_failed"]);
  });

  test("nothing can log in: skipping leads to the end, not in a circle", async () => {
    const t = await setup({ loginKind: "K1", fails: "login" });
    t.begin();
    await t.login();
    assert.equal((await t.act({ type: "skip" })).step, "B4");
    assert.equal((await t.act({ type: "skip" })).step, "B5");
    const verdict = await finish(t);
    assert.deepEqual([verdict.history, verdict.overall], ["inconclusive", "inconclusive"]);
  });
});

describe("V2 does not answer", () => {
  test("only after two attempts, and then the trial goes to its end", async () => {
    const t = await setup({ offer: { on: "603_1", data: WEB_OFFER } });
    t.phoneSync.script.push("silent", "asleep");
    t.begin();
    let view = await t.login();
    assert.deepEqual([view.problem, view.v2Silent], [{ type: "sync", error: "no_answer" }, false]);
    view = await t.act({ type: "resync" });
    assert.deepEqual([view.problem, view.v2Silent], [{ type: "sync", error: "phone_asleep" }, true]);
    assert.equal((await t.act({ type: "next" })).step, "B5");
    const verdict = await finish(t);
    assert.deepEqual([verdict.v2_no_answer, verdict.history, verdict.overall], [true, "fail", "fail"]);
  });

  test("a refusal is an answer", async () => {
    const t = await setup({ offer: { on: "603_1", data: WEB_OFFER } });
    t.phoneSync.script.push("refuse", "refuse");
    t.begin();
    await t.login();
    assert.equal((await t.act({ type: "resync" })).v2Silent, false);
  });
});

describe("the wrong account", () => {
  test("by name: no checksession", async () => {
    const t = await setup();
    t.begin();
    t.stub.phone.scan({ display_name: "Người Khác" });
    const view = await t.act({ type: "start" });
    assert.equal(view.problem?.type === "scan" && view.problem.outcome, "wrong_account");
    assert.ok(!t.stub.paths().some((p) => p.includes("checksession")));
  });

  test("by uid: logged out before any sync request", async () => {
    const t = await setup({ hubUids: [UID], offer: { on: "603_1", data: WEB_OFFER } });
    t.begin();
    const view = await t.login();
    assert.deepEqual(view.problem, { type: "scan", outcome: "hub_account_logged_in", logout: "ok", name: null });
    assert.deepEqual([t.stub.sessions.size, t.sockets.size, t.frames.length, t.phoneSync.requests.length], [0, 0, 0, 0]);
    assert.equal(t.of("session")[0]!.outcome, "hub_account");
  });
});

describe("stopping", () => {
  test("30 idle minutes: logged out, messages and names gone; counts and step stay", async () => {
    const t = await setup({ offer: { on: "603_1", data: WEB_OFFER }, timings: { idleMs: 400 } });
    t.begin();
    await t.login();
    await t.act({ type: "next" });
    await until(() => t.view().stopped === "idle" && !t.view().closing);
    let view = t.view();
    assert.equal(t.stub.sessions.size, 0);
    assert.deepEqual([view.accountName, view.loggedIn, view.hasHistory, view.live, view.lastLogout], [null, false, false, { in: 0, out: 0 }, "ok"]);
    assert.ok(!JSON.stringify(view).includes("MARKER"));

    view = await t.act({ type: "resume" });
    assert.equal(view.step, "setup");
    t.begin();
    view = t.view();
    assert.deepEqual([view.step, view.loggedIn, view.steps[0]], ["B2", false, { id: "B1", done: true }]);
    // The step goes on after another login.
    view = await t.login();
    assert.deepEqual([view.step, view.hasHistory], ["B2", true]);
    view = await t.act({ type: "resync" });
    assert.equal(view.steps.find((s) => s.id === "B2")!.done, true);
  });

  test("a running sync is no idle time", async () => {
    const t = await setup({ offer: { on: "603_1", data: WEB_OFFER }, timings: { idleMs: 60, waitMs: 400 } });
    t.begin();
    const view = await t.login();
    assert.deepEqual([view.stopped, view.fetched?.messages], [null, 160]);
  });

  for (const [when, behaviour] of [["while the phone asks", "ask_and_wait"], ["while data comes", "stall"]] as const) {
    test(`Dừng ${when}: the phone is released, the session logged out`, async () => {
      const t = await setup({ offer: { on: "603_1", data: WEB_OFFER }, timings: { sync: { confirmMs: 20_000, batchMs: 20_000 } } });
      t.phoneSync.script.push(behaviour);
      t.begin();
      t.agree();
      t.trial.act({ type: "start" });
      await until(() => t.phoneSync.requests.length === 1);
      t.trial.act({ type: "stop" });
      assert.equal(t.view().closing, true);
      refuses(() => t.trial.act({ type: "resume" }), "still_closing");
      await t.idle();
      assert.deepEqual([t.stub.sessions.size, t.view().lastLogout, t.view().problem], [0, "ok", null]);
      await until(() => t.phoneSync.disposed.length === 1);
    });
  }

  test("a confirm that comes after Dừng is logged out", async () => {
    const t = await setup();
    t.begin();
    t.trial.act({ type: "start" });
    t.stub.phone.scan();
    await until(() => t.view().job?.phase === "scanned");
    t.trial.act({ type: "stop" });
    t.stub.phone.confirm();
    await t.idle();
    assert.deepEqual([t.stub.sessions.size, t.view().lastLogout], [0, "ok"]);
    assert.ok(!t.stub.paths().some((p) => p.includes("checksession")));
  });

  test("SIGTERM with an open session logs out", async () => {
    const t = await setup({ offer: { on: "603_1", data: WEB_OFFER } });
    t.begin();
    await t.login();
    await t.trial.shutdown(5_000);
    assert.equal(t.stub.sessions.size, 0);
  });

  test("a failed logout is told, and the messages go all the same", async () => {
    const t = await setup({ offer: { on: "603_1", data: WEB_OFFER }, logout: "no_token" });
    t.begin();
    await t.login();
    const view = await t.act({ type: "stop" });
    assert.deepEqual([view.lastLogout, view.hasHistory], ["failed_token", false]);
    await until(() => t.sockets.size === 0);
  });

  test("an account in trouble ends the trial for good", async () => {
    const t = await setup({ offer: { on: "603_1", data: WEB_OFFER } });
    t.begin();
    await t.login();
    const view = await t.act({ type: "report", reason: "account_verify" });
    assert.deepEqual([view.finalStop, t.stub.sessions.size], [true, 0]);
    refuses(() => t.trial.act({ type: "resume" }), "not_now");
  });
});

describe("other troubles", () => {
  test("a decoder that needs `new Function`: no code is shown", async () => {
    const t = await setup({ loadDecoder: () => Promise.reject(new EvalError("blocked")) });
    t.begin();
    const view = await t.act({ type: "start" });
    assert.deepEqual(view.problem, { type: "decoder", codegen: true });
    assert.equal(t.stub.requests.length, 0);
  });

  test("ids that cannot be looked up: told apart from ids Zalo does not know, and criterion 3 fails", async () => {
    const t = await setup({ loginKind: "none", fails: "ids" });
    t.begin();
    await t.login();
    const [history] = t.of("history");
    assert.deepEqual([history!.messages, history!.threads_unresolved, history!.id_requests_failed], [160, 4, 1]);
    for (const type of ["next", "skip", "skip"]) await t.act({ type });
    assert.equal((await finish(t)).threads, "fail");
  });

  test("the listener drops and comes back: no message lost", async () => {
    const w = world();
    const t = await setup({ world: w, offer: { on: "603_1", data: WEB_OFFER } });
    t.begin();
    await t.login();
    t.drop();
    await until(() => t.sockets.size === 1);
    await t.act({ type: "next" });
    await t.act({ type: "skip" });
    await t.act({ type: "check" });
    assert.deepEqual([t.of("live")[0]!.drops, t.of("live")[0]!.missed], [1, 0]);
  });

  test("Zalo ends the session in B2: log in again and go on, but the verdict remembers", async () => {
    const t = await setup({ offer: { on: "603_1", data: WEB_OFFER } });
    t.begin();
    await t.login();
    await t.act({ type: "next" });
    t.kick();
    await until(() => t.view().listenerEnded);
    assert.equal(t.view().loggedIn, false);
    refuses(() => t.trial.act({ type: "resync" }), "not_now");
    const view = await t.login();
    assert.deepEqual([view.step, view.loggedIn, view.hasHistory, t.stub.sessions.size], ["B2", true, true, 1]);
    assert.deepEqual([t.of("listener")[0]!.ended, t.of("listener")[0]!.codes], [true, [3003]]);
    await t.act({ type: "skip" });
    await t.act({ type: "check" });
    await t.act({ type: "checks", answers: ["match", "match", "match"] });
    await t.act({ type: "skip" });
    const verdict = await finish(t);
    assert.deepEqual([verdict.history, verdict.ids, verdict.listener], ["pass", "pass", "fail"]);
  });

  test("scans per step are limited, and actions out of turn refused", async () => {
    const t = await setup();
    refuses(() => t.trial.act({ type: "start" }), "not_now");
    refuses(() => t.trial.act({ type: "setup", phone: "iphone", name: HUB }), "hub_account");
    t.begin();
    for (const type of ["check", "checks", "resync", "next", "logout", "finish"]) refuses(() => t.trial.act({ type }), "not_now");
    refuses(() => t.trial.act({ type: "constructor" }), "bad_request");
    for (let i = 0; i < MAX_SCANS_PER_STEP; i++) {
      t.stub.phone.scan({ display_name: "Người Khác" });
      await t.act({ type: "start" });
    }
    refuses(() => t.trial.act({ type: "start" }), "too_many_scans");
  });
});

test("nothing personal is printed: markers in text, names, ids, key, links and cookies", async () => {
  const output = listenToOutput();
  let t: Trial;
  try {
    t = await setup({ offer: { on: "603_1", data: WEB_OFFER } });
    t.stub.phone.scan({ display_name: "MARKER-ACCOUNT", avatar: "https://a.example/MARKER.png" });
    t.stub.phone.confirm();
    t.begin("MARKER-ACCOUNT");
    await t.act({ type: "start" });
    await t.act({ type: "next" });
    reply(t, 7);
    await until(() => t.view().live.out === 1);
    t.phoneSync.script.push("ask", "partial");
    await t.act({ type: "resync" });
    t.phoneSync.script.push("ask", "garbage", "lost_download");
    await t.act({ type: "resync" });
    await t.act({ type: "next" });
    await t.act({ type: "check" });
    await t.act({ type: "checks", answers: t.view().shown!.map(() => "mismatch") });
    await t.act({ type: "stop" });
  } finally {
    output.restore();
  }
  const printed = JSON.stringify(t.lines);
  assert.ok(t.of("history_cell").length > 0 && t.of("match_cell").length > 0 && t.of("checks").length === 1);
  for (const secret of ["MARKER", UID, "5000000000000000001", "88000", "session-", "secret", "example"]) {
    assert.ok(!printed.includes(secret), secret);
    assert.ok(!output.text().includes(secret), `${secret} past the recorder`);
  }
  assert.ok(!JSON.stringify(t.view()).includes("MARKER"), "the page keeps nothing after a stop");
  assert.ok(t.lines.every((l) => l.refused_fields === undefined));
});
