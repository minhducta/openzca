// What openzca sends Zalo at a QR login and at a session login, compared request by request with the real zca-js
// 2.2.0 (the version before the upgrade). Everything answers from tests/helpers/stub-zalo.ts.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, afterEach, beforeEach, mock, test } from "node:test";
import { createStubZalo, type Seen, type StubZalo } from "./helpers/stub-zalo.js";

process.env.OPENZCA_HOME = await fs.mkdtemp(path.join(os.tmpdir(), "openzca-test-home-"));
const { loginWithQrHeadless, loginWithStoredCredentials } = await import("../src/lib/client.js");
const { saveCredentials } = await import("../src/lib/store.js");
const { Zalo } = await import("zca-js");
type ZaloClass = new (options: object) => {
  login(credentials: object): Promise<unknown>;
  loginQR(options: object, callback?: (event: { type: number }) => void): Promise<unknown>;
};
const Zalo220 = ((await import("zca-js-2.2.0")) as unknown as { Zalo: ZaloClass }).Zalo;

const CREDENTIALS = {
  imei: "fake-imei",
  userAgent: "fake-agent",
  cookie: [
    { key: "zpsid", value: "fake-1", domain: "zalo.me", path: "/", secure: true },
    { key: "zpw_sek", value: "fake-2", domain: "chat.zalo.me", path: "/", secure: true },
  ],
};
const realFetch = globalThis.fetch;

beforeEach(() => {
  // Both libraries then draw the same time, random numbers and device id, so their requests can be equal.
  mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  mock.method(Math, "random", () => 0.123456789);
  mock.method(crypto, "randomUUID", () => "00000000-0000-4000-8000-000000000000");
});
afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
  globalThis.fetch = realFetch;
  delete process.env.OPENZCA_ZALO_API_TYPE;
  delete process.env.OPENZCA_ZALO_API_VERSION;
});
after(() => fs.rm(process.env.OPENZCA_HOME!, { recursive: true, force: true }));

/** How often a poll repeats depends on timing; that each repeat is identical does not. */
function collapse(requests: Seen[]): Seen[] {
  const out: Seen[] = [];
  for (const request of requests) {
    const previous = out.at(-1);
    if (previous && request.url.includes("/waiting-") && previous.url === request.url) {
      assert.deepEqual(request, previous);
    } else out.push(request);
  }
  return out;
}

async function record(login: (stub: StubZalo) => Promise<unknown>): Promise<Seen[]> {
  const stub = createStubZalo();
  globalThis.fetch = stub.fetch;
  await login(stub);
  return collapse(stub.requests);
}

const scanAndConfirm = async (stub: StubZalo, login: Promise<unknown>) => {
  await new Promise((resolve) => setTimeout(resolve, 30)); // a few "not yet" answers first
  stub.phone.scan();
  await new Promise((resolve) => setTimeout(resolve, 30));
  stub.phone.confirm();
  await login;
};
const sessionLogin = () =>
  record(async () => {
    await saveCredentials("t", CREDENTIALS as never);
    await loginWithStoredCredentials("t", { selfListen: true });
  });
const versions = (requests: Seen[]) =>
  requests
    .map((r) => new URL(r.url).searchParams)
    .filter((params) => params.has("client_version"))
    .map((params) => `${params.get("type")}/${params.get("client_version")}`);

test("QR login sends exactly what zca-js 2.2.0 sends", async () => {
  const ours = await record((stub) => scanAndConfirm(stub, loginWithQrHeadless("qr", { onQr() {} })));
  const reference = await record((stub) => scanAndConfirm(stub, new Zalo220({ logging: false }).loginQR({}, () => {})));
  assert.equal(reference.length, 11);
  assert.deepEqual(ours, reference);
});

test("session login sends exactly what zca-js 2.2.0 sends, and never asks for the version", async () => {
  const ours = await sessionLogin();
  const reference = await record(() => new Zalo220({ logging: false, selfListen: true }).login(CREDENTIALS));
  assert.deepEqual(ours, reference);
  assert.deepEqual(
    ours.map((r) => new URL(r.url).host + new URL(r.url).pathname),
    ["registry.npmjs.org/zca-js", "wpa.chat.zalo.me/api/login/getLoginInfo", "wpa.chat.zalo.me/api/login/getServerInfo"],
  );
  assert.deepEqual(versions(ours), ["30/685", "30/685"]);
});

test("the version variables reach every login request, and nothing else is asked", async () => {
  process.env.OPENZCA_ZALO_API_VERSION = "695";
  assert.deepEqual(versions(await sessionLogin()), ["30/695", "30/695"]);
  process.env.OPENZCA_ZALO_API_TYPE = "31";
  const requests = await sessionLogin();
  assert.deepEqual(versions(requests), ["31/695", "31/695"]);
  assert.equal(requests.length, 3);
});

test("a bad version variable fails before any request", async () => {
  process.env.OPENZCA_ZALO_API_VERSION = "latest";
  const requests = await record(async () => {
    await assert.rejects(sessionLoginRaw(), /OPENZCA_ZALO_API_VERSION must be a positive integer/);
  });
  assert.deepEqual(requests, []);
});
const sessionLoginRaw = () => loginWithStoredCredentials("t");

test("the vendored library refuses a missing version instead of detecting it", async () => {
  for (const options of [{}, { apiType: 30 }, { apiVersion: 685 }, { apiType: 30, apiVersion: 0 }]) {
    const requests = await record(async () => {
      const zalo = new Zalo({ logging: false, ...options });
      await assert.rejects(zalo.login(CREDENTIALS as never), /apiType.*apiVersion/);
      await assert.rejects(zalo.loginQR({}), /apiType.*apiVersion/);
    });
    assert.deepEqual(requests, []);
  }
});

test("zca-js is bundled: openzca declares its runtime dependencies and not zca-js itself", async () => {
  const root = path.resolve(import.meta.dirname, "..");
  const { dependencies } = createRequire(import.meta.url)("../package.json") as { dependencies: Record<string, string> };
  assert.ok(!("zca-js" in dependencies));
  const src = path.join(root, "vendor/zca-js/src");
  const files = (await fs.readdir(src, { recursive: true })).filter((name) => name.endsWith(".ts"));
  const imported = new Set<string>();
  for (const file of files) {
    for (const [, name] of (await fs.readFile(path.join(src, file), "utf8")).matchAll(/^import (?!type).*from "([^.][^"]*)"/gm)) {
      if (!name!.startsWith("node:") && name !== "fs" && name !== "events") imported.add(name!);
    }
  }
  assert.ok(imported.size >= 8);
  for (const name of imported) assert.ok(name in dependencies, `${name} is not declared`);
});
