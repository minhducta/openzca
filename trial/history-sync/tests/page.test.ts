import assert from "node:assert/strict";
import { describe, test } from "node:test";
import * as page from "../public/view.js";
import { SCAN_ERRORS, SCAN_OUTCOMES } from "../src/login.ts";
import { ANSWER_CHOICES, KIND_IDS, STEPS, STOP_REASONS } from "../src/steps.ts";
import { ACTION_ERRORS } from "../src/setup.ts";
import { createTrial, type TrialView } from "../src/trial.ts";

type Node = { tag: string; class: string; props: Record<string, unknown>; children: (Node | string)[] };
const { ERRORS, OUTCOMES, QUESTIONS, STEP_NAMES } = page as unknown as {
  ERRORS: Record<string, string>;
  OUTCOMES: Record<string, unknown>;
  QUESTIONS: { id: string; choices: Record<string, string> }[];
  STEP_NAMES: Record<string, string>;
};
const render = page.render as unknown as (state: unknown, ui: object) => Node;

const all = (node: Node | string): Node[] => (typeof node === "string" ? [] : [node, ...node.children.flatMap(all)]);
const text = (node: Node | string | number): string =>
  typeof node === "object" ? node.children.map(text).join(typeof node === "object" && /^(p|li|h\d|div|label)$/.test(node.tag) ? "" : " ") : String(node);
const ui = (extra = {}) => ({ answers: {}, phone: null, version: "", name: "", error: null, busy: false, smallScreen: false, ...extra });
const full = Object.fromEntries(QUESTIONS.map((q) => [q.id, "unsure"]));

const base: TrialView = {
  ...createTrial({ hubNames: [], record: () => {}, scan: () => new Promise(() => {}) }).view(),
  step: "K1",
  accountName: "A",
  attemptsLeft: 5,
};
const show = (trial: Partial<TrialView>, extra = {}) =>
  render({ access: { state: "active" }, trial: { ...base, ...trial } }, ui(extra));
const ended = (outcome: string, extra = {}) => ({ outcome, error: null, logout: null, name: null, ...extra }) as TrialView["ended"];
const running = (extra: object) =>
  ({ kind: "K1", phase: "qr", image: "data:image/png;base64,AA", layer: 1, secondsLeft: 90, name: null, avatar: null, closing: false, ...extra }) as TrialView["run"];
const mainButtons = (node: Node) => all(node).filter((n) => n.class === "main" && n.tag === "button");

describe("words", () => {
  test("every code of the server has a text", () => {
    for (const code of ACTION_ERRORS) assert.ok(ERRORS[code], code);
    for (const outcome of SCAN_OUTCOMES) assert.ok(OUTCOMES[outcome], outcome);
    for (const { id } of STEPS) assert.ok(STEP_NAMES[id], id);
    for (const kind of KIND_IDS) assert.ok(STEP_NAMES[kind], kind);
    for (const reason of STOP_REASONS) {
      assert.ok(!text(show({ stopped: reason })).includes("undefined"), reason);
    }
    assert.ok(SCAN_ERRORS.length > 0);
  });

  test("the questions offer exactly the choices the server takes, `unsure` always among them", () => {
    assert.deepEqual(
      Object.fromEntries(QUESTIONS.map((q) => [q.id, Object.keys(q.choices)])),
      Object.fromEntries(Object.entries(ANSWER_CHOICES).map(([id, choices]) => [id, [...choices]])),
    );
    for (const q of QUESTIONS) assert.equal(q.choices.unsure, "Không chắc");
  });
});

describe("one main button at a time", () => {
  const cases: [string, Partial<TrialView>, string | null][] = [
    ["setup", { step: "setup", accountName: null }, "Bắt đầu"],
    ["ready", {}, "Lấy mã QR"],
    ["code on screen", { run: running({}) }, null],
    ["confirm screen", { run: running({ phase: "scanned", name: "A" }) }, "Lưu và tiếp tục"],
    ["declined", { ended: ended("declined"), canAnswer: true }, "Lưu và tiếp tục"],
    ["code expired", { ended: ended("qr_expired") }, "Lấy mã mới"],
    ["wrong account", { ended: ended("wrong_account", { name: "B" }) }, "Lấy mã mới"],
    ["not testable", { ended: ended("not_testable") }, "Tiếp tục"],
    ["failed", { ended: ended("failed") }, "Lấy mã mới"],
    ["too many scans", { ended: ended("failed"), attemptsLeft: 0 }, null],
    ["stopped", { stopped: "user" }, "Làm tiếp"],
    ["stopped for good", { stopped: "account_restricted", finalStop: true }, null],
    ["finish", { step: "finish" }, "Kết thúc"],
  ];
  for (const [title, trial, label] of cases) {
    test(title, () => assert.deepEqual(mainButtons(show(trial)).map(text), label ? [label] : []));
  }
});

describe("what the user is told", () => {
  test("answers can be saved only after the phone declined, and only when complete", () => {
    const save = (trial: Partial<TrialView>, answers: object) => mainButtons(show(trial, { answers }))[0]!.props.disabled;
    assert.equal(save({ run: running({ phase: "scanned", name: "A" }) }, full), true);
    assert.equal(save({ ended: ended("declined"), canAnswer: true }, {}), true);
    assert.equal(save({ ended: ended("declined"), canAnswer: true }, full), false);
  });

  test("a second scan says the code changed", () => {
    assert.match(text(show({ run: running({ layer: 2 }) })), /quét mã mới/);
  });

  test("not testable never reads as no box", () => {
    assert.match(text(show({ ended: ended("not_testable") })), /không phải “không có ô”/);
  });

  test("a failed logout says what to do on the phone, a good one does not claim too much", () => {
    const failed = text(show({ ended: ended("confirmed_by_mistake", { logout: "failed_token" }), canAnswer: true }));
    assert.match(failed, /chưa đăng xuất được/);
    assert.match(failed, /Thiết bị đăng nhập/);
    const good = text(show({ ended: ended("confirmed_by_mistake", { logout: "ok" }), canAnswer: true }));
    assert.match(good, /đã đăng xuất ngay/);
    assert.match(good, /Thiết bị đăng nhập/);
    const late = text(show({ stopped: "user", lateLogout: "failed_logout" }));
    assert.match(late, /chưa đăng xuất được/);
    assert.doesNotMatch(late, /không giữ phiên/);
  });

  test("a hub account: decline, and what to do with the channel", () => {
    const words = text(show({ ended: ended("hub_account") }));
    assert.match(words, /Từ chối/);
    assert.match(words, /quét lại mã QR của kênh đó trong hub/);
  });

  test("the red warning is announced before the first scan", () => {
    assert.match(text(show({ step: "setup", accountName: null })), /cảnh báo đỏ/);
  });

  test("small screens are sent to a computer, whatever the access", () => {
    for (const access of [{ state: "none" }, { state: "waiting", code: "ABCDEF", secondsLeft: 60 }, { state: "active" }]) {
      const words = text(render({ access, trial: access.state === "active" ? base : undefined }, ui({ smallScreen: true })));
      assert.match(words, /Hãy mở trên máy tính/);
      assert.ok(!words.includes("ABCDEF"));
    }
  });

  test("stopping is possible on every step until the end", () => {
    for (const trial of [{ step: "setup" }, { step: "K0" }, {}, { run: running({}) }, { step: "finish" }] as Partial<TrialView>[]) {
      assert.ok(all(show(trial)).some((n) => n.props.action === "stop"));
    }
  });

  test("a name with markup stays text", () => {
    const tree = show({ run: running({ phase: "scanned", name: "<img src=x>" }) });
    assert.ok(all(tree).some((n) => n.children.includes("<img src=x>")));
  });
});
