/** The login after the confirm, against the real zca-js on a stub: what is asked, and when it is undone. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { Agent } from "node:http";
import { afterEach, describe, test } from "node:test";
import { hashUid, readHubUids } from "../src/hub-uids.ts";
import { QR_KINDS } from "../src/kinds.ts";
import { runScan } from "../src/login.ts";
import { openSession } from "../src/session.ts";
import { newContext, type ContextBase } from "../src/zca.ts";
import { Zalo } from "../vendor/zca-js/dist/zalo.js";
import { createPhone } from "./support/fake-phone.ts";
import { FAST, until } from "./support/helpers.ts";
import { createStubAccount, type AccountOptions, type StubAccount } from "./support/stub-account.ts";

const UID = "1000000000000000001";
const accounts: StubAccount[] = [];
afterEach(async () => {
  for (const account of accounts.splice(0)) await account.close();
});

async function login(options: Partial<AccountOptions> = {}, extra: { hub?: string[]; signal?: AbortSignal; url?: string; agent?: Agent } = {}) {
  const account = await createStubAccount({ uid: UID, phone: createPhone([]), ...options });
  accounts.push(account);
  const egress = { fetch: account.fetch, agent: extra.agent } as never;
  const ctx: ContextBase = newContext(egress, QR_KINDS.K3.userAgent);
  account.stub.phone.scan();
  account.stub.phone.confirm();
  const scan = await runScan({
    kind: QR_KINDS.K3,
    ctx,
    checkName: () => "ok",
    onEvent: () => {},
    signal: new AbortController().signal,
    limits: FAST,
    keepSession: true,
  });
  assert.equal(scan.outcome, "confirmed");
  assert.equal(account.stub.sessions.size, 1);
  const result = await openSession({
    ctx,
    confirmUrl: extra.url ?? null,
    egress,
    isHubUid: (uid) => (extra.hub ?? []).includes(uid),
    signal: extra.signal ?? new AbortController().signal,
    connectMs: 1_000,
  });
  return { account, result };
}

describe("open", () => {
  test("ok: the same two requests as the pin's own login, then the socket is up", async () => {
    const { account, result } = await login();
    assert.ok(result.outcome === "ok");
    assert.equal(result.session.uid, UID);
    assert.equal(account.sockets.size, 1);

    const reference = await createStubAccount({ uid: UID, phone: createPhone([]) });
    accounts.push(reference);
    reference.stub.phone.scan();
    reference.stub.phone.confirm();
    const zalo = new Zalo({ logging: false, checkUpdate: false, polyfill: reference.fetch });
    await zalo.loginQR({}, () => {});
    const finishing = (a: StubAccount) => a.stub.requests.filter((r) => /checksession|userinfo/.test(r.url));
    assert.equal(finishing(reference).length, 2);
    assert.deepEqual(finishing(account), finishing(reference));

    assert.equal(await result.session.close(), "ok");
    assert.equal(account.stub.sessions.size, 0);
    await until(() => account.sockets.size === 0);
    assert.equal(result.session.stats.ended, false, "our own close is not a loss");
  });

  test("a hub account: logged out before the socket and before any sync request", async () => {
    const { account, result } = await login({}, { hub: [UID] });
    assert.deepEqual(result, { outcome: "hub_account", error: null, logout: "ok" });
    assert.equal(account.stub.sessions.size, 0);
    assert.equal(account.sockets.size + account.frames.length, 0);
  });

  for (const fails of ["checksession", "userinfo", "login", "socket"] as const) {
    test(`${fails} fails: the session is ended all the same`, async () => {
      const { account, result } = await login({ fails });
      assert.deepEqual(result, { outcome: "failed", error: fails, logout: "ok" });
      assert.equal(account.stub.sessions.size, 0);
    });
  }

  test("stopped after the confirm: no checksession, logged out", async () => {
    const { account, result } = await login({}, { signal: AbortSignal.abort() });
    assert.deepEqual(result, { outcome: "stopped", error: null, logout: "ok" });
    assert.ok(!account.stub.paths().some((p) => p.includes("checksession")));
  });

  test("the address in the confirm answer is followed only to Zalo's login host", async () => {
    const asked = async (url: string) => {
      const { account, result } = await login({}, { url });
      if (result.outcome === "ok") await result.session.close();
      return account.stub.requests.map((r) => r.url).filter((u) => u.includes("checksession") || u.includes("evil"));
    };
    assert.match((await asked("https://id.zalo.me/account/checksession?own=1"))[0]!, /own=1/);
    for (const bad of ["https://evil.example/checksession", "http://id.zalo.me/x", "nonsense", "https://id.zalo.me.evil.example/"]) {
      const urls = await asked(bad);
      assert.equal(urls.length, 1);
      assert.match(urls[0]!, /^https:\/\/id\.zalo\.me\/account\/checksession\?continue=/);
    }
  });
});

describe("listener", () => {
  test("a dropped connection is counted and comes back; a kick is the end", async () => {
    const { account, result } = await login();
    assert.ok(result.outcome === "ok");
    const { stats } = result.session;
    account.drop();
    await until(() => account.sockets.size === 1 && stats.drops === 1);
    assert.deepEqual([stats.codes, stats.ended], [[1006], false]);
    account.kick();
    await until(() => stats.ended);
    assert.deepEqual([stats.drops, stats.codes], [2, [1006, 3003]]);
    assert.equal(await result.session.close(), "ok");
  });

  test("every socket goes through the agent of the egress, the one after a drop too", async () => {
    let used = 0;
    const agent = new Agent();
    const connect = (agent as unknown as { createConnection: (...args: unknown[]) => unknown }).createConnection;
    Object.assign(agent, { createConnection: (...args: unknown[]) => (used++, connect.apply(agent, args)) });
    const { account, result } = await login({}, { agent });
    assert.ok(result.outcome === "ok");
    assert.equal(used, 1);
    account.drop();
    await until(() => account.sockets.size === 1 && result.session.stats.drops === 1);
    assert.equal(used, 2);
    await result.session.close();
  });

  test("control queues can still be read after a reconnect", async () => {
    const { account, result } = await login();
    assert.ok(result.outcome === "ok");
    account.drop();
    await until(() => account.sockets.size === 1 && result.session.stats.drops === 1);
    const queues: string[] = [];
    result.session.onControls(({ queue }) => queues.push(queue));
    await until(() => {
      result.session.pullControls(1, null);
      return queues.includes("603_1");
    });
    await result.session.close();
  });
});

describe("hub ids", () => {
  test("the command turns ids into salted hashes that main.ts can read, and prints no id", () => {
    const run = (input: string) => execFileSync(process.execPath, ["src/cli/hash-uids.ts"], { input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
    const line = run(`${UID}\n 2000000000000000002 \n`);
    assert.ok(!line.includes(UID));
    const isHub = readHubUids(line)!;
    assert.deepEqual([isHub(UID), isHub("2000000000000000002"), isHub("3000000000000000003")], [true, true, false]);
    assert.notEqual(run(UID), run(UID), "a new salt each time");
    assert.throws(() => run("a name\n"));
    assert.equal(readHubUids(run(""))!(UID), false);
  });

  test("anything but the documented form is refused", () => {
    const salt = "ab".repeat(16);
    assert.ok(readHubUids(JSON.stringify({ salt, hashes: [hashUid(salt, UID)] })));
    for (const bad of ["", "[]", "null", "{}", `{"salt":"x","hashes":[]}`, `{"salt":"${salt}","hashes":["${UID}"]}`, `{"salt":"${salt}"}`]) {
      assert.equal(readHubUids(bad), null, bad);
    }
  });
});
