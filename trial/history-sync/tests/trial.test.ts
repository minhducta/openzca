import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import type { ScanRecord } from "../src/login.ts";
import { runScan } from "../src/login.ts";
import { createRecorder } from "../src/results.ts";
import { MAX_SCANS_PER_KIND, createTrial, type ActionError, type Trial } from "../src/trial.ts";
import { newContext } from "../src/zca.ts";
import { ACCOUNT, FAST, HUB, stubEgress, until } from "./support/helpers.ts";
import { createStubZalo, type StubOptions } from "./support/stub-zalo.ts";

const ANSWERS = { box: "yes", app: "zalo_web", device: "other", warning: "yes", second_scan: "no" };
const open: Trial[] = [];
afterEach(async () => {
  for (const trial of open.splice(0)) await trial.shutdown(3_000);
});

function setup(options: StubOptions & { idleMs?: number } = {}) {
  const stub = createStubZalo(options);
  const lines: Record<string, unknown>[] = [];
  const trial = createTrial({
    hubNames: [HUB],
    idleMs: options.idleMs,
    record: createRecorder((line) => lines.push(JSON.parse(line))),
    scan: (o) => runScan({ ...o, ctx: newContext(stubEgress(stub), o.kind.userAgent), limits: FAST }),
  });
  open.push(trial);
  const begin = () => trial.act({ type: "setup", phone: "android", version: "25.12.1", name: ACCOUNT });
  /** One scan of the current step, ended by the phone. */
  const scanOnce = async (phone: () => void) => {
    trial.act({ type: "start" });
    phone();
    await until(() => !trial.view().run);
  };
  const decline = () => {
    stub.phone.scan();
    stub.phone.decline();
  };
  return { stub, trial, lines, begin, scanOnce, decline };
}

const refuses = (run: () => void, code: ActionError) =>
  assert.throws(run, (error: { code?: string }) => error.code === code);

describe("the walk through part A", () => {
  async function walk(boxes: Record<string, string>) {
    const t = setup();
    t.begin();
    const visited: string[] = [];
    while (t.trial.view().step !== "finish") {
      const step = t.trial.view().step;
      visited.push(step);
      if (step !== "K0") await t.scanOnce(t.decline);
      t.trial.act({ type: "answer", answers: { ...ANSWERS, box: boxes[step] ?? "no" } });
    }
    t.trial.act({ type: "finish" });
    return { ...t, visited };
  }

  test("order K0, K1, K3, K2; one line per step", async () => {
    const { visited, lines, trial } = await walk({ K0: "yes", K3: "yes" });
    assert.deepEqual(visited, ["K0", "K1", "K3", "K2"]);
    assert.deepEqual(
      lines.map((l) => [l.event, l.kind].filter(Boolean).join(" ")),
      ["setup", "answers K0", "scan K1", "answers K1", "scan K3", "answers K3", "scan K2", "answers K2", "finished"],
    );
    assert.equal(trial.view().finished, true);
    assert.equal(trial.view().accountName, null);
  });

  test("K4 comes only when K0 shows the box and K2 and K3 do not", async () => {
    assert.ok((await walk({ K0: "yes" })).visited.includes("K4"));
    for (const boxes of [{ K0: "no" }, { K0: "unsure" }, { K0: "yes", K2: "yes" }, { K0: "yes", K3: "unsure" }]) {
      assert.ok(!(await walk(boxes as unknown as Record<string, string>)).visited.includes("K4"), JSON.stringify(boxes));
    }
  });
});

describe("recovery", () => {
  test("not testable: no question is asked, the walk goes on", async () => {
    const { trial, begin, scanOnce, stub, lines } = setup();
    begin();
    trial.act({ type: "answer", answers: ANSWERS });
    await scanOnce(() => stub.phone.askSecondScan({ new_qr_supported: true }));
    assert.equal(trial.view().ended?.outcome, "not_testable");
    refuses(() => trial.act({ type: "answer", answers: { ...ANSWERS, box: "no" } }), "not_now");
    trial.act({ type: "next" });
    assert.equal(trial.view().step, "K3");
    assert.ok(!lines.some((l) => l.event === "answers" && l.kind === "K1"));
  });

  test("a wrong account can be tried again, the name shown to the user but not kept for printing", async () => {
    const { trial, begin, scanOnce, stub, decline, lines } = setup();
    begin();
    trial.act({ type: "answer", answers: ANSWERS });
    await scanOnce(() => stub.phone.scan({ display_name: "Người Khác" }));
    assert.deepEqual([trial.view().ended?.outcome, trial.view().ended?.name], ["wrong_account", "Người Khác"]);
    assert.equal(trial.view().canAnswer, false);
    await scanOnce(decline);
    assert.equal(trial.view().canAnswer, true);
    assert.deepEqual(lines.filter((l) => l.event === "scan").map((l) => l.attempt), [1, 2]);
  });

  test("a finished step can be repeated alone", async () => {
    const { trial, begin, scanOnce, decline } = setup();
    begin();
    trial.act({ type: "answer", answers: ANSWERS });
    await scanOnce(decline);
    trial.act({ type: "answer", answers: ANSWERS });
    trial.act({ type: "goto", step: "K1" });
    await scanOnce(decline);
    trial.act({ type: "answer", answers: { ...ANSWERS, box: "no" } });
    assert.equal(trial.view().step, "K3");
  });

  test("a kind can be skipped, and scans per kind are limited", async () => {
    const { trial, begin, scanOnce, stub } = setup();
    begin();
    trial.act({ type: "skip" });
    for (let i = 0; i < MAX_SCANS_PER_KIND; i++) await scanOnce(() => stub.phone.scan({ status: 5 }));
    refuses(() => trial.act({ type: "start" }), "too_many_scans");
    trial.act({ type: "skip" });
    assert.equal(trial.view().step, "K3");
  });

  test("bad input is refused with a reason", () => {
    const { trial, begin } = setup();
    refuses(() => trial.act({ type: "setup", phone: "android", name: "  " }), "bad_name");
    refuses(() => trial.act({ type: "setup", phone: "nokia", name: ACCOUNT }), "bad_request");
    refuses(() => trial.act({ type: "setup", phone: "iphone", name: ACCOUNT, version: "my phone" }), "bad_version");
    refuses(() => trial.act({ type: "setup", phone: "iphone", name: HUB }), "hub_account");
    refuses(() => trial.act({ type: "goto", step: "K3" }), "not_now");
    begin();
    refuses(() => trial.act({ type: "answer", answers: { ...ANSWERS, box: "maybe" } }), "answers_missing");
    refuses(() => trial.act({ type: "start" }), "not_now");
    refuses(() => trial.act({ type: "goto", step: "K4" }), "not_now");
    refuses(() => trial.act({ type: "toString" }), "bad_request");
  });
});

describe("stopping", () => {
  const onConfirmScreen = async (options: StubOptions & { idleMs?: number } = {}) => {
    const t = setup(options);
    t.begin();
    t.trial.act({ type: "skip" });
    t.trial.act({ type: "start" });
    t.stub.phone.scan();
    await until(() => t.trial.view().run?.phase === "scanned");
    return t;
  };

  test("a confirm that comes after Dừng is logged out, and the page says so", async () => {
    const { trial, stub } = await onConfirmScreen();
    trial.act({ type: "stop" });
    assert.deepEqual([trial.view().run?.closing, trial.view().run?.name, trial.view().accountName], [true, null, null]);
    refuses(() => trial.act({ type: "resume" }), "still_closing");
    stub.phone.confirm();
    await until(() => !trial.view().run);
    assert.equal(stub.sessions.size, 0);
    assert.equal(trial.view().lateLogout, "ok");
    trial.act({ type: "resume" });
    assert.equal(trial.view().step, "setup");
  });

  test("shutdown waits for the phone's last word", async () => {
    const { trial, stub } = await onConfirmScreen();
    setTimeout(() => stub.phone.confirm(), 40);
    await trial.shutdown(3_000);
    assert.equal(stub.sessions.size, 0);
    assert.equal(trial.view().run, null);
  });

  test("idle: the name goes, results and place stay", async () => {
    const { trial, begin, lines } = setup({ idleMs: 40 });
    begin();
    trial.act({ type: "answer", answers: ANSWERS });
    await until(() => trial.view().stopped === "idle");
    assert.equal(trial.view().accountName, null);
    assert.ok(lines.some((l) => l.event === "stopped" && l.reason === "idle"));
    trial.act({ type: "resume" });
    begin();
    assert.equal(trial.view().step, "K1");
    assert.equal(trial.view().steps.find((s) => s.id === "K0")?.done, true);
  });

  test("a restricted account ends the trial for good", async () => {
    const { trial, begin } = setup();
    begin();
    refuses(() => trial.act({ type: "report", reason: "idle" }), "bad_request");
    trial.act({ type: "report", reason: "account_restricted" });
    assert.equal(trial.view().finalStop, true);
    refuses(() => trial.act({ type: "resume" }), "not_now");
    refuses(() => trial.act({ type: "start" }), "not_now");
  });
});

test("nothing personal is printed: markers in every field Zalo or the user fills", async () => {
  const MARK = "MARKER";
  const lines: string[] = [];
  const stub = createStubZalo();
  const marked: typeof fetch = async (url, init) => {
    const response = await stub.fetch(url, init);
    response.headers.append("set-cookie", `secret=${MARK}-cookie; Domain=.zalo.me; Path=/`);
    return response;
  };
  const trial = createTrial({
    hubNames: [`${MARK}-hub`],
    record: createRecorder((line) => lines.push(line)),
    scan: (o) => runScan({ ...o, ctx: newContext({ ...stubEgress(stub), fetch: marked }, o.kind.userAgent), limits: FAST }),
  });
  open.push(trial);

  // Anything written past the recorder counts as well.
  const originals = [process.stdout.write, process.stderr.write] as const;
  let leaked = "";
  const spy = ((chunk: unknown) => ((leaked += String(chunk)), true)) as typeof process.stdout.write;
  process.stdout.write = spy;
  process.stderr.write = spy;
  try {
    const name = `${MARK}-name`;
    const person = { display_name: name, avatar: `https://a.example/${MARK}-avatar`, uid: `${MARK}-uid` };
    trial.act({ type: "setup", phone: "android", version: "", name });
    trial.act({ type: "answer", answers: { ...ANSWERS, note: `${MARK}-note` } });
    const endings = [
      () => {
        stub.phone.askSecondScan({ token: `${MARK}-token`, code: `${MARK}-code` });
        stub.phone.scan(person);
        stub.phone.confirm();
      },
      () => stub.phone.scan({ ...person, display_name: `${MARK}-other` }),
      () => stub.phone.scan({ ...person, status: `${MARK}-status` , display_name: `${MARK}-hub` }),
      () => stub.phone.askSecondScan({ new_qr_supported: true, token: `${MARK}-token` }),
    ];
    for (const ending of endings) {
      trial.act({ type: "start" });
      ending();
      await until(() => !trial.view().run);
    }
    trial.act({ type: "stop" });
  } finally {
    [process.stdout.write, process.stderr.write] = originals;
  }
  assert.equal(lines.filter((l) => l.includes('"event":"scan"')).length, 4);
  assert.ok(!lines.join("").includes(MARK), lines.join(""));
  assert.ok(!leaked.includes(MARK));
  assert.ok(!JSON.stringify(trial.view()).includes(MARK), "the page keeps nothing after a stop");
});

test("the recorder refuses what does not fit a field", () => {
  const lines: string[] = [];
  const record = createRecorder((line) => lines.push(line), () => new Date(0));
  const scan = { kind: "K1", zalo_code: 1234567890123, outcome: "a name" as ScanRecord["outcome"], name: "x", statuses: [4, null] };
  record("scan", scan);
  assert.deepEqual(JSON.parse(lines[0]!), {
    ts: "1970-01-01T00:00:00.000Z",
    event: "scan",
    kind: "K1",
    zalo_code: null,
    outcome: null,
    statuses: [4, null],
    refused_fields: 3,
  });
});
