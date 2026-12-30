import assert from "node:assert/strict";
import { describe, test } from "node:test";
import jsQR from "jsqr";
import { drawQr, qrModules, serverQr } from "../src/qr.ts";
import { HUB, scan, until } from "./support/helpers.ts";
import { PNG, createStubZalo, type StubZalo } from "./support/stub-zalo.ts";

const never = (stub: StubZalo, part: string) =>
  assert.deepEqual(stub.requests.filter((r) => r.url.includes(part)).map((r) => r.url), []);

/** Reads a code the way a phone does, from pixels. */
function readQr(modules: boolean[][]): string | undefined {
  const scale = 4;
  const quiet = 4;
  const size = (modules.length + 2 * quiet) * scale;
  const pixels = new Uint8ClampedArray(size * size * 4).fill(255);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (!modules[Math.floor(y / scale) - quiet]?.[Math.floor(x / scale) - quiet]) continue;
      pixels.fill(0, (y * size + x) * 4, (y * size + x) * 4 + 3);
    }
  }
  const read = (jsQR as unknown as { default?: typeof jsQR }).default ?? jsQR;
  return (read as unknown as (p: Uint8ClampedArray, w: number, h: number) => { data: string } | null)(pixels, size, size)?.data;
}

describe("one scan", () => {
  test("declined: name and avatar shown, no checksession, no session", async () => {
    const stub = createStubZalo();
    const { events, done } = scan(stub);
    stub.phone.scan();
    stub.phone.decline();
    const record = await done;
    assert.equal(record.outcome, "declined");
    assert.deepEqual(events.map((e) => e.type), ["qr", "scanned"]);
    assert.deepEqual(events[1], { type: "scanned", name: "Tài Khoản Thử", avatar: "https://avatar.example/a.png", verdict: "ok" });
    never(stub, "checksession");
  });

  test("a code nobody scans expires", async () => {
    const stub = createStubZalo();
    const record = await scan(stub, "K1", { limits: { scanMs: 40 } }).done;
    assert.equal(record.outcome, "qr_expired");
  });

  test("the scan limit does not cover reading the confirm screen", async () => {
    const stub = createStubZalo();
    const { done } = scan(stub, "K1", { limits: { scanMs: 60 } });
    stub.phone.scan();
    setTimeout(() => stub.phone.decline(), 150);
    assert.equal((await done).outcome, "declined");
  });

  test("a phone that never answers ends the confirm wait", async () => {
    const stub = createStubZalo();
    const { done } = scan(stub, "K1", { limits: { confirmMs: 40 } });
    stub.phone.scan();
    assert.equal((await done).outcome, "confirm_timeout");
  });

  test("Zalo's own expiry answers", async () => {
    const early = createStubZalo();
    early.phone.scanError(-14);
    assert.equal((await scan(early).done).outcome, "qr_expired");
    const late = createStubZalo();
    late.phone.scan();
    late.phone.confirmError(-14);
    assert.equal((await scan(late).done).outcome, "confirm_timeout");
  });

  test("failures are codes, never the raw answer", async () => {
    const page = await scan(createStubZalo({ loginPage: "changed" })).done;
    assert.deepEqual([page.outcome, page.error], ["failed", "login_page"]);

    const refused = createStubZalo();
    refused.phone.scanError(-99);
    const record = await scan(refused).done;
    assert.deepEqual([record.outcome, record.error, record.zaloCode], ["failed", "scan_answer", -99]);

    const failed = createStubZalo();
    failed.phone.scan({ status: 5 });
    assert.equal((await scan(failed).done).error, "scan_failed");
  });

  test("a lost connection is retried, and gives up in the end", async () => {
    const stub = createStubZalo();
    let drops = 2;
    const flaky = { ...stub, fetch: (async (url: string, init: RequestInit) => {
      if (url.includes("waiting-scan") && drops-- > 0) throw new TypeError("socket");
      return stub.fetch(url, init);
    }) as typeof fetch };
    stub.phone.scan();
    stub.phone.decline();
    assert.equal((await scan(flaky).done).outcome, "declined");

    drops = 1_000;
    const record = await scan(flaky).done;
    assert.deepEqual([record.outcome, record.error], ["failed", "network"]);
  });
});

describe("second scan", () => {
  test("the shown code is drawn from the token, not the server's image", async () => {
    const stub = createStubZalo();
    const { events, done } = scan(stub, "K2");
    stub.phone.askSecondScan();
    stub.phone.scan();
    stub.phone.decline();
    const record = await done;
    const second = events[1]!;
    assert.ok(second.type === "qr");
    assert.equal(second.layer, 2);
    assert.equal(second.image, drawQr("http://zaloapp.com/qr/l?tk=second-token"));
    assert.notEqual(second.image, serverQr(PNG));
    assert.deepEqual(
      [record.outcome, record.statuses, record.newQrSupported, record.secondImagePresent, record.secondTokenPresent, record.extraScans],
      ["declined", [4, null], false, true, true, 1],
    );
    // Both the second wait and the confirm go on the new code.
    const bodies = stub.requests.filter((r) => r.url.includes("/waiting-")).map((r) => new URLSearchParams(r.body).get("code"));
    assert.equal(bodies.at(-1), "second-code");
    assert.ok(bodies.includes("code-1"));
  });

  test("the drawn code reads back as Zalo's link", () => {
    const text = "http://zaloapp.com/qr/l?tk=AbC-123_xyz.0987654321AbC-123_xyz";
    assert.equal(readQr(qrModules(text)), text);
  });

  test("without a token the server's image is used; with neither the scan fails", async () => {
    const image = createStubZalo();
    const shown = scan(image);
    image.phone.askSecondScan({ token: undefined });
    image.phone.scan();
    image.phone.decline();
    await shown.done;
    assert.equal((shown.events[1] as { image: string }).image, serverQr(PNG));

    const nothing = createStubZalo();
    nothing.phone.askSecondScan({ token: undefined, image: undefined });
    assert.equal((await scan(nothing).done).error, "second_scan");
  });

  test("new_qr_supported: true is not testable, whatever the kind", async () => {
    for (const kind of ["K1", "K2", "K3", "K4"] as const) {
      const stub = createStubZalo();
      const { events, done } = scan(stub, kind);
      stub.phone.askSecondScan({ new_qr_supported: true });
      const record = await done;
      assert.deepEqual([record.outcome, record.newQrSupported], ["not_testable", true]);
      assert.equal(events.length, 1);
      never(stub, "waiting-confirm");
    }
  });

  test("a server that asks forever is cut off", async () => {
    const stub = createStubZalo();
    for (let i = 0; i < 10; i++) stub.phone.askSecondScan();
    assert.equal((await scan(stub).done).error, "second_scan");
  });
});

describe("right account", () => {
  for (const [title, name, outcome] of [
    ["another name", "Người Khác", "wrong_account"],
    ["a hub channel", HUB, "hub_account"],
    ["a hub channel in other case", HUB.toUpperCase(), "hub_account"],
    ["no name at all", undefined, "wrong_account"],
  ] as const) {
    test(`${title} aborts before the confirm step and without checksession`, async () => {
      const stub = createStubZalo();
      stub.phone.scan({ display_name: name });
      stub.phone.confirm();
      const record = await scan(stub).done;
      assert.equal(record.outcome, outcome);
      never(stub, "checksession");
      never(stub, "waiting-confirm");
      assert.equal(stub.sessions.size, 0);
    });
  }

  test("a hub name wins even when it is also the typed name", async () => {
    const stub = createStubZalo();
    stub.phone.scan({ display_name: HUB });
    assert.equal((await scan(stub, "K3", { account: HUB }).done).outcome, "hub_account");
  });

  test("letters composed differently and extra spaces are the same name", async () => {
    const stub = createStubZalo();
    stub.phone.scan({ display_name: ` ${"Tài  Khoản Thử".normalize("NFD")} ` });
    stub.phone.decline();
    assert.equal((await scan(stub).done).outcome, "declined");
  });
});

describe("confirmed by mistake", () => {
  test("the session is logged out at once, without checksession", async () => {
    for (const kind of ["K1", "K2", "K3", "K4"] as const) {
      const stub = createStubZalo();
      stub.phone.scan();
      stub.phone.confirm();
      const record = await scan(stub, kind).done;
      assert.deepEqual([record.outcome, record.logout], ["confirmed_by_mistake", "ok"]);
      assert.equal(stub.sessions.size, 0);
      never(stub, "checksession");
    }
  });

  test("a logout that fails is tried again and then reported", async () => {
    for (const [logout, result] of [
      ["no_token", "failed_token"],
      ["no_page", "failed_logout"],
      ["setsid_fails", "failed_setsid"],
    ] as const) {
      const stub = createStubZalo({ logout });
      stub.phone.scan();
      stub.phone.confirm();
      const record = await scan(stub).done;
      assert.deepEqual([record.outcome, record.logout], ["confirmed_by_mistake", result]);
      assert.equal(stub.paths().filter((p) => p.endsWith("/logout-token")).length, 2);
      never(stub, "checksession");
    }
  });

  test("stopped on the confirm screen: a late confirm is still logged out", async () => {
    const stub = createStubZalo();
    const stop = new AbortController();
    const { events, done } = scan(stub, "K3", { signal: stop.signal });
    stub.phone.scan();
    await until(() => events.some((e) => e.type === "scanned"));
    stop.abort();
    setTimeout(() => stub.phone.confirm(), 50);
    const record = await done;
    assert.deepEqual([record.outcome, record.logout], ["confirmed_by_mistake", "ok"]);
    assert.equal(stub.sessions.size, 0);
  });

  test("stopped before the scan: ends at once", async () => {
    const stub = createStubZalo();
    const stop = new AbortController();
    const { events, done } = scan(stub, "K3", { signal: stop.signal });
    await until(() => events.length === 1);
    stop.abort();
    assert.equal((await done).outcome, "stopped");
    never(stub, "waiting-confirm");
  });
});
