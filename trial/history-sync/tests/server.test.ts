import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { promisify } from "node:util";
import { startAdmin } from "../src/admin.ts";
import { CODE_TTL_MS, MAX_WAITING, MAX_WAITING_PER_CLIENT, createPairing } from "../src/pairing.ts";
import { createRateLimit } from "../src/rate-limit.ts";
import { createPageServer, type ServerOptions } from "../src/server.ts";
import { createTrial } from "../src/trial.ts";

const ORIGIN = "https://trial.example";
const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function serve(extra: Partial<ServerOptions> = {}) {
  const pairing = createPairing();
  const trial = createTrial({ hubNames: [], record: () => {}, scan: () => new Promise(() => {}) });
  const server = createPageServer({ trial, pairing, publicOrigin: ORIGIN, clientIpHeader: "x-real-ip", ...extra });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise((resolve) => (server.close(resolve), server.closeAllConnections())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  /** A browser: keeps its cookie. */
  const browser = (ip = "8.8.4.4") => {
    let cookie = "";
    const call = async (path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const response = await fetch(base + path, {
        method: body === undefined ? "GET" : "POST",
        headers: { cookie, "x-real-ip": ip, ...(body === undefined ? {} : { origin: ORIGIN, "content-type": "application/json" }), ...headers },
        body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
      });
      const set = response.headers.get("set-cookie");
      if (set) cookie = set.split(";")[0]!;
      return { status: response.status, headers: response.headers, body: await response.json().catch(() => null) };
    };
    return { call, pair: async () => (await call("/api/pair", {})).body.access.code as string };
  };
  return { pairing, trial, browser, base };
}

describe("pairing", () => {
  test("only the browser with the cookie gets in, and only after the approval", async () => {
    const { browser, pairing } = await serve();
    const owner = browser();
    const other = browser("1.1.1.1");
    const code = await owner.pair();
    assert.match(code, /^[A-HJKMNP-Z2-9]{6}$/);
    assert.equal((await owner.call("/api/state")).body.trial, undefined);
    assert.equal((await owner.call("/api/action", { type: "stop" })).status, 401);

    const otherCode = await other.pair();
    assert.notEqual(otherCode, code);
    assert.equal(pairing.approve(` ${code.toLowerCase()} `), true);
    assert.equal((await owner.call("/api/state")).body.trial.step, "setup");
    assert.equal((await other.call("/api/state")).body.access.state, "waiting");
    // Knowing the code is worth nothing without the cookie.
    assert.equal((await browser().call("/api/state")).body.access.state, "none");
    assert.equal(pairing.approve(code), false);
  });

  test("a second approved browser replaces the first; revoke closes both", async () => {
    const { browser, pairing } = await serve();
    const [first, second] = [browser(), browser("1.1.1.1")];
    pairing.approve(await first.pair());
    pairing.approve(await second.pair());
    assert.equal((await first.call("/api/action", { type: "stop" })).status, 401);
    assert.equal((await second.call("/api/state")).body.access.state, "active");
    pairing.revoke();
    assert.equal((await second.call("/api/state")).body.access.state, "none");
  });

  test("asking again keeps the code of a waiting browser", async () => {
    const { browser } = await serve();
    const owner = browser();
    assert.equal(await owner.pair(), await owner.pair());
  });

  test("codes expire after 60 minutes", () => {
    let now = 0;
    const pairing = createPairing(() => now);
    const cookie = pairing.request("a")!;
    const access = pairing.access(cookie);
    assert.ok(access.state === "waiting");
    now = CODE_TTL_MS - 1;
    assert.equal(pairing.access(cookie).state, "waiting");
    now = CODE_TTL_MS;
    assert.equal(pairing.approve(access.code), false);
    assert.equal(pairing.access(cookie).state, "none");
  });

  test("at most 20 codes wait, and one address cannot take them all", () => {
    const pairing = createPairing();
    for (let i = 0; i < MAX_WAITING_PER_CLIENT; i++) assert.ok(pairing.request("one"));
    assert.equal(pairing.request("one"), null);
    for (let i = MAX_WAITING_PER_CLIENT; i < MAX_WAITING; i++) assert.ok(pairing.request(`c${i}`));
    assert.equal(pairing.request("late"), null);
  });

  test("the cookie is out of reach of scripts and other sites", async () => {
    const { browser } = await serve();
    const set = (await browser().call("/api/pair", {})).headers.get("set-cookie")!;
    assert.match(set, /^__Host-trial=[\w-]{43}; Path=\/; Max-Age=604800; HttpOnly; Secure; SameSite=Strict$/);
  });
});

describe("requests", () => {
  test("a wrong or missing Origin changes nothing", async () => {
    const { browser, pairing, trial } = await serve();
    const owner = browser();
    pairing.approve(await owner.pair());
    for (const origin of ["https://evil.example", "http://trial.example", "null", ""]) {
      assert.equal((await owner.call("/api/action", { type: "stop" }, { origin })).status, 403, origin);
      assert.equal((await browser().call("/api/pair", {}, { origin })).status, 403, origin);
    }
    assert.equal(trial.view().stopped, null);
    assert.equal((await owner.call("/api/action", { type: "stop" })).status, 200);
    assert.equal(trial.view().stopped, "user");
  });

  test("requests and codes are limited per address", async () => {
    const { browser } = await serve({ limits: { requestsPerMinute: 4, pairingsPer10Minutes: 1 } });
    await browser("1.1.1.1").pair();
    assert.equal((await browser("1.1.1.1").call("/api/pair", {})).body.error, "too_many_requests");
    await browser("1.1.1.1").call("/api/state");
    await browser("1.1.1.1").call("/api/state");
    assert.equal((await browser("1.1.1.1").call("/api/state")).status, 429);
    assert.equal((await browser("9.9.9.9").call("/api/state")).status, 200);
    let now = 0;
    const allow = createRateLimit(1, 100, () => now);
    assert.deepEqual([allow("a"), allow("a"), ((now = 100), allow("a"))], [true, false, true]);
  });

  test("everything is no-store; bad bodies and unknown paths are refused", async () => {
    const { browser, pairing } = await serve();
    const owner = browser();
    pairing.approve(await owner.pair());
    for (const path of ["/", "/app.js", "/view.js", "/style.css", "/api/state", "/healthz", "/nothing"]) {
      const { headers, status } = await owner.call(path);
      assert.equal(status, path === "/nothing" ? 404 : 200, path);
      assert.equal(headers.get("cache-control"), "no-store", path);
      assert.match(headers.get("content-security-policy")!, /default-src 'none'/);
    }
    assert.equal((await owner.call("/api/action", "[1]")).status, 400);
    assert.equal((await owner.call("/api/action", "{")).status, 400);
    assert.equal((await owner.call("/api/action", { type: "x".repeat(5_000) })).status, 413);
    assert.equal((await owner.call("/api/action", { type: "start" }, { "content-type": "text/plain" })).status, 415);
    const refused = await owner.call("/api/action", { type: "start" });
    assert.deepEqual([refused.status, refused.body], [409, { error: "not_now" }]);
  });
});

test("the approval command works over the private socket and prints no secret", async () => {
  const dir = mkdtempSync(join(tmpdir(), "trial-"));
  closers.push(() => rmSync(dir, { recursive: true, force: true }));
  const socket = join(dir, "admin.sock");
  const pairing = createPairing();
  let approvals = 0;
  const admin = await startAdmin(pairing, socket, () => approvals++);
  closers.push(() => new Promise((resolve) => admin.close(resolve)));
  assert.equal(statSync(socket).mode & 0o077, 0);

  const cookie = pairing.request("a")!;
  const access = pairing.access(cookie);
  assert.ok(access.state === "waiting");
  const run = (...args: string[]) =>
    promisify(execFile)(process.execPath, ["src/cli/pair.ts", ...args], { env: { ...process.env, ADMIN_SOCKET: socket } }).then(
      ({ stdout, stderr }) => ({ code: 0, out: stdout + stderr }),
      (error: { code: number; stdout: string; stderr: string }) => ({ code: error.code, out: error.stdout + error.stderr }),
    );

  assert.equal((await run("approve", "ZZZZZZ")).code, 1);
  assert.equal((await run("approve", "../x")).code, 2);
  const approved = await run("approve", access.code);
  assert.equal(approved.code, 0);
  assert.ok(!approved.out.includes(cookie));
  assert.deepEqual([pairing.access(cookie).state, approvals], ["active", 1]);
  assert.equal((await run("revoke")).code, 0);
  assert.equal(pairing.access(cookie).state, "none");
});
