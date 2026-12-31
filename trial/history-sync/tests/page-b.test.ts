import assert from "node:assert/strict";
import { describe, test } from "node:test";
import * as page from "../public/view.js";
import * as pageB from "../public/view-b.js";
import { SCAN_OUTCOMES } from "../src/login.ts";
import { ACTION_ERRORS } from "../src/setup.ts";
import { STOP_REASONS } from "../src/steps.ts";
import { B_STEPS, FALLBACKS } from "../src/steps-b.ts";
import { SYNC_ERRORS } from "../src/sync.ts";
import { createTrialB, type TrialBView } from "../src/trial-b.ts";

type Node = { tag: string; class: string; props: Record<string, unknown>; children: (Node | string)[] };
const render = page.render as unknown as (state: unknown, ui: object) => Node;
const all = (node: Node | string): Node[] => (typeof node === "string" ? [] : [node, ...node.children.flatMap(all)]);
const text = (node: Node | string | number): string => (typeof node === "object" ? node.children.map(text).join("") : String(node));
const ui = (extra = {}) => ({ answers: {}, picks: {}, phone: null, version: "", name: "", error: null, busy: false, smallScreen: false, ...extra });

const trial = createTrialB({
  hubNames: [],
  record: () => {},
  loginKind: "K3",
  fetch,
  loadDecoder: () => new Promise(() => {}),
  scan: () => new Promise(() => {}),
});
trial.act({ type: "setup", phone: "iphone", name: "A" });
const base = trial.view();
const show = (state: Partial<TrialBView>, extra = {}) => render({ access: { state: "active" }, trial: { ...base, ...state } }, ui(extra));
const main = (state: Partial<TrialBView>, extra = {}) => all(show(state, extra)).filter((n) => n.class === "main" && n.tag === "button");
const job = (extra: object) =>
  ({ phase: "listing", image: null, layer: 1, secondsLeft: 60, name: null, avatar: null, phoneAsks: false, done: 1, total: 2, messages: 3, ...extra }) as TrialBView["job"];
const sync = (error: string) => ({ type: "sync", error }) as TrialBView["problem"];
const scan = (outcome: string, logout: string | null = null) => ({ type: "scan", outcome, logout, name: "B" }) as TrialBView["problem"];
const live = { loggedIn: true, hasHistory: true };
const shown = ["An", "Bình", "Nhóm"].map((name) => ({ name, chat: "direct", messages: 1234, oldest: "2026-12-01", day: "2026-12-20", dayMessages: 5 })) as TrialBView["shown"];

describe("words", () => {
  const words = (node: Node) => {
    const t = text(node);
    assert.doesNotMatch(t, /undefined|null|NaN|\[object/);
    return t;
  };

  test("every code the server can send has a text", () => {
    for (const code of ACTION_ERRORS) assert.ok((page.ERRORS as Record<string, string>)[code], code);
    for (const step of B_STEPS) assert.ok((pageB.STEP_NAMES_B as Record<string, string>)[step], step);
    for (const error of SYNC_ERRORS) assert.ok((pageB.SYNC_ERRORS as Record<string, string>)[error], error);
    for (const outcome of [...SCAN_OUTCOMES, "login_failed", "hub_account_logged_in"]) {
      for (const logout of ["ok", "failed_token", null]) assert.ok(words(show({ problem: scan(outcome, logout) })).length > 50, outcome);
    }
    for (const reason of STOP_REASONS) for (const lastLogout of ["ok", "failed_token", null] as const) words(show({ stopped: reason, lastLogout }));
    for (const fallback of FALLBACKS) words(show({ step: "B4", fallback }));
    const phases = ["decoder", "preparing", "qr", "scanned", "opening", "key", "listing", "waiting", "fetching", "resolving", "comparing", "logout"];
    for (const phase of phases) for (const step of B_STEPS) words(show({ step, job: job({ phase, name: "A" }) }));
  });
});

describe("one main button at a time", () => {
  const cases: [string, Partial<TrialBView>, string | null, object?][] = [
    ["setup", { step: "setup", accountName: null }, "Bắt đầu"],
    ["log in", {}, "Lấy mã QR"],
    ["working", { job: job({}) }, null],
    ["the box was forgotten", { ...live, keyMissing: true }, "Tôi quên chọn ô, quét lại"],
    ["scan failed", { problem: scan("qr_expired") }, "Lấy mã mới"],
    ["sync failed", { loggedIn: true, problem: sync("rejected") }, "Đồng bộ lại"],
    ["sync failed too often", { loggedIn: true, problem: sync("rejected"), syncsLeft: 0 }, "Chuyển sang cách không chọn ô"],
    ["V2 silent", { loggedIn: true, problem: sync("no_answer"), v2Silent: true }, "Sang bước kết thúc"],
    ["B1 done", { ...live, fetched: { conversations: 1, messages: 1 }, steps: [{ id: "B1", done: true }] }, "Tiếp tục"],
    ["B2", { ...live, step: "B2" }, "Đồng bộ lại"],
    ["B2 done", { ...live, step: "B2", steps: [{ id: "B2", done: true }] }, "Tiếp tục"],
    ["B2 after a stop", { step: "B2" }, "Lấy mã QR"],
    ["B2 after Zalo ended the session", { step: "B2", listenerEnded: true }, "Lấy mã QR"],
    ["B3", { ...live, step: "B3" }, "Bắt đầu so sánh"],
    ["B3 to answer", { ...live, step: "B3", shown }, "Lưu và tiếp tục"],
    ["B3 with nothing to show", { ...live, step: "B3", shown: [] }, "Tiếp tục"],
    ["B4 with a session", { ...live, step: "B4" }, "Đăng xuất và lấy mã mới"],
    ["B5", { step: "B5" }, "Đăng xuất"],
    ["B5 logged out", { step: "B5", loggedOut: true }, "Kết thúc"],
    ["finished", { step: "B5", finished: true }, null],
    ["stopping", { stopped: "user", closing: true }, null],
    ["stopped", { stopped: "user" }, "Làm tiếp"],
    ["stopped for good", { stopped: "account_restricted", finalStop: true }, null],
  ];
  for (const [title, state, label] of cases) {
    test(title, () => assert.deepEqual(main(state).map(text), label ? [label] : []));
  }
});

describe("the order without a box to tick (PART_B_LOGIN=none)", () => {
  const noBox = { fallback: "no_box", kind: "K1", step: "B4", steps: ["B4", "B2", "B3", "B5"].map((id) => ({ id, done: false })) } as Partial<TrialBView>;
  const skip = (state: Partial<TrialBView>) =>
    all(show({ ...noBox, ...state })).filter((n) => ["skip", "next"].includes(n.props.action as string)).map(text);

  test("no screen promises a box, a step or a second login it does not have", () => {
    const phases = ["decoder", "preparing", "qr", "scanned", "opening", "key", "listing", "waiting", "fetching", "resolving", "comparing"];
    const screens: Partial<TrialBView>[] = [
      { step: "setup", accountName: null },
      ...(["B4", "B2", "B3", "B5"] as const).flatMap((step) => [
        { step },
        { ...live, step },
        { ...live, step, fetched: { conversations: 1, messages: 1 }, steps: noBox.steps!.map((s) => ({ ...s, done: true })) },
        { step, listenerEnded: true },
        { step, problem: scan("wrong_account") },
        { step, problem: scan("failed"), loginStuck: true },
        { step, problem: scan("not_testable"), loginStuck: true, scansLeft: 0 },
        { ...live, step, problem: sync("rejected") },
        ...phases.map((phase) => ({ step, job: job({ phase, name: "A" }) })),
      ]),
      { step: "B5", loggedOut: true },
      { step: "B5", finished: true },
      { stopped: "user" },
    ];
    for (const state of screens) {
      const words = text(show({ ...noBox, ...state }));
      assert.doesNotMatch(words, /Quên chọn ô|không chọn ô|có chọn ô|Lần này|Hãy chọn ô|chọn ô “|“Chuẩn bị”|kiểu mã mới/i, JSON.stringify(state));
    }
  });

  test("the user learns that there is no box, and what to do should one appear", () => {
    assert.match(text(show(noBox)), /kiểu mã này không hiện ô đồng bộ/);
    assert.match(text(show({ ...noBox, job: job({ phase: "scanned", name: "A" }) })), /Nếu điện thoại vẫn hiện, hãy bỏ chọn ô đó.*Đồng ý/);
  });

  test("K1 keeps failing: try again or go to the end", () => {
    const stuck = { ...noBox, problem: scan("login_failed", "ok"), loginStuck: true };
    assert.match(text(show(stuck)), /không còn kiểu mã nào khác.*lấy mã mới để thử lại.*sang bước kết thúc/);
    assert.deepEqual([main(stuck).map(text), skip(stuck)], [["Lấy mã mới"], ["Bỏ qua, sang bước kết thúc"]]);
    const over = { ...stuck, scansLeft: 0 };
    assert.doesNotMatch(text(show(over)), /để thử lại/);
    assert.deepEqual([main(over), skip(over)], [[], ["Bỏ qua, sang bước kết thúc"]]);
    // Someone pressing Từ chối is no failure of the kind.
    assert.doesNotMatch(text(show({ ...stuck, problem: scan("declined") })), /không còn kiểu mã nào khác/);
  });
});

describe("what the user is told", () => {
  test("tick the box in B1, not in B4, and agree instead of declining", () => {
    assert.match(text(show({ job: job({ phase: "scanned", name: "A" }) })), /chọn ô “Đồng bộ tin nhắn.*Đồng ý/);
    assert.match(text(show({ step: "B4", job: job({ phase: "scanned", name: "A" }) })), /bỏ chọn ô/);
  });

  test("when the phone asks, that comes before everything else", () => {
    assert.match(text(show({ job: job({ phase: "fetching", phoneAsks: true }) })), /Điện thoại đang hỏi/);
  });

  test("guard 2: nobody in the test may be a hub account, members of the group included", () => {
    assert.match(text(show({ ...live, step: "B2" })), /mọi thành viên của nhóm thử đều không được là tài khoản đang nối với hub/);
  });

  test("a hub account that logged in: what became of the session, and of the hub's channel", () => {
    const failed = text(show({ problem: scan("hub_account_logged_in", "failed_token") }));
    assert.match(failed, /quét lại mã QR của kênh/);
    assert.match(failed, /Thiết bị đăng nhập/);
    assert.doesNotMatch(text(show({ problem: scan("hub_account_logged_in", "ok") })), /tự xoá phiên/);
  });

  test("B3 shows names, counts and dates, in Vietnamese form", () => {
    const words = text(show({ ...live, step: "B3", shown }));
    assert.match(words, /An.*Ngày 20\/12\/2026: 5 tin.*1\.234 tin.*01\/12\/2026/);
    const save = (picks: object) => main({ ...live, step: "B3", shown }, { picks })[0]!.props.disabled;
    assert.equal(save({ "check-0": "match", "check-1": "match" }), true);
    assert.equal(save({ "check-0": "match", "check-1": "mismatch", "check-2": "match" }), false);
  });

  test("a failed logout never reads as a good one", () => {
    const words = text(show({ step: "B5", loggedOut: true, lastLogout: "failed_logout" }));
    assert.match(words, /chưa đăng xuất được.*Thiết bị đăng nhập/);
    assert.doesNotMatch(words, /Trang đã đăng xuất/);
  });

  test("stopping is possible on every step until the end", () => {
    for (const step of B_STEPS) assert.ok(all(show({ step })).some((n) => n.props.action === "stop"), step);
    assert.ok(all(show({ job: job({}) })).some((n) => n.props.action === "stop"));
  });
});
