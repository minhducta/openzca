/** K1 against the real zca-js 2.2.0 and K3 against the pin, request by request, up to the confirm step. */
import assert from "node:assert/strict";
import { test } from "node:test";
import * as zca220 from "zca-js-2.2.0";
import { CHROME_UA, FIREFOX_UA } from "../src/kinds.ts";
import { Zalo as ZaloPin } from "../vendor/zca-js/dist/zalo.js";
import { scan, until } from "./support/helpers.ts";
import { createStubZalo, type Seen, type StubZalo } from "./support/stub-zalo.ts";

const DECLINED_EVENT = 3;
/** The typings of 2.2.0 do not resolve under NodeNext. */
const Zalo220 = (zca220 as unknown as { Zalo: unknown }).Zalo;
type LoginQR = (options: object, callback: (event: { type: number }) => void) => Promise<unknown>;

/** Drives a library's own `loginQR` until the phone declines. */
async function library(Zalo: new (options: object) => { loginQR: unknown }, stub: StubZalo) {
  const zalo = new Zalo({ logging: false, checkUpdate: false, polyfill: stub.fetch });
  await new Promise<void>((resolve, reject) => {
    (zalo.loginQR as LoginQR).call(zalo, {}, (event) => event.type === DECLINED_EVENT && resolve()).catch(reject);
  });
}

/** Two "not yet" answers for each poll, then a scan, then a decline. */
async function drive(stub: StubZalo, login: () => Promise<unknown>) {
  const count = (path: string) => stub.paths().filter((p) => p.endsWith(path)).length;
  const done = login();
  await until(() => count("/waiting-scan") >= 2);
  stub.phone.scan();
  await until(() => count("/waiting-confirm") >= 2);
  stub.phone.decline();
  await done;
  return stub.requests;
}

/** How often a poll repeats depends on timing; that each repeat is identical does not. */
function collapse(requests: Seen[]) {
  const out: Seen[] = [];
  for (const request of requests) {
    const previous = out.at(-1);
    if (previous && request.url.includes("/waiting-") && previous.url === request.url) assert.deepEqual(request, previous);
    else out.push(request);
  }
  return out;
}

const ours = async (kind: "K1" | "K2" | "K3" | "K4") => {
  const stub = createStubZalo();
  return collapse(await drive(stub, () => scan(stub, kind).done));
};
const theirs = async (Zalo: unknown) => {
  const stub = createStubZalo();
  return collapse(await drive(stub, () => library(Zalo as never, stub)));
};

test("K1 sends what zca-js 2.2.0 sends", async () => {
  const [mine, reference] = [await ours("K1"), await theirs(Zalo220)];
  assert.equal(reference.length, 6);
  assert.deepEqual(mine, reference);
});

test("K3 sends what the pin sends", async () => {
  const [mine, reference] = [await ours("K3"), await theirs(ZaloPin)];
  assert.equal(reference.length, 5);
  assert.deepEqual(mine, reference);
});

test("the reference libraries really differ, so the two tests above can fail", async () => {
  assert.notDeepEqual(await theirs(Zalo220), await theirs(ZaloPin));
});

test("K2 is K1 with another `continue` and `Referer`, nothing else", async () => {
  const [k1, k2] = [await ours("K1"), await ours("K2")];
  const pc = encodeURIComponent("https://zalo.me/pc");
  const chat = encodeURIComponent("https://chat.zalo.me/");
  assert.notDeepEqual(k2, k1);
  const moved = k1.map((request) => ({
    ...request,
    headers: { ...request.headers, referer: request.headers.referer!.replace(pc, chat) },
    body: request.body.replace(pc, chat),
  }));
  assert.deepEqual(k2, moved);
});

test("K4 is K3 with cliGenQR=1 and a Chrome User-Agent", async () => {
  const [k3, k4] = [await ours("K3"), await ours("K4")];
  const changed = k3.map((request) => ({
    ...request,
    headers: { ...request.headers, "user-agent": CHROME_UA },
    body: request.body.replace("cliGenQR=0", "cliGenQR=1"),
  }));
  assert.equal(k3[0]!.headers["user-agent"], FIREFOX_UA);
  assert.ok(k3.some((r) => r.body.includes("cliGenQR=0")));
  assert.deepEqual(k4, changed);
});
