/** Zalo's servers, the phone and the user's browser for scripts/container-test.sh. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:https";
import { setTimeout as sleep } from "node:timers/promises";
import { createStubZalo } from "../support/stub-zalo.ts";

const PAGE = "http://gate:8086";
const ANSWERS = { box: "no", app: "zalo_me", device: "firefox_windows", warning: "no", second_scan: "no" };
const NAME = "MARKER Tài Khoản";

const stub = createStubZalo({ holdMs: 500 });
createServer({ key: readFileSync("/certs/stub.key"), cert: readFileSync("/certs/stub.crt") }, (req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (chunk: Buffer) => chunks.push(chunk)).on("end", async () => {
    const headers = Object.fromEntries(Object.entries(req.headers).map(([name, value]) => [name, String(value)]));
    const reply = await stub.handle({
      method: req.method ?? "GET",
      url: `https://${req.headers.host}${req.url}`,
      headers,
      body: Buffer.concat(chunks).toString("utf8"),
    });
    for (const [name, value] of reply.headers ?? []) res.appendHeader(name, value);
    res.writeHead(reply.status ?? 200).end(reply.body);
  });
}).listen(443);

let cookie = "";
async function call(path: string, body?: object) {
  const response = await fetch(PAGE + path, {
    method: body ? "POST" : "GET",
    headers: { cookie, origin: process.env.TEST_ORIGIN!, ...(body ? { "content-type": "application/json" } : {}) },
    body: body && JSON.stringify(body),
  });
  cookie = response.headers.get("set-cookie")?.split(";")[0] ?? cookie;
  const answer = await response.json();
  assert.equal(response.status, 200, JSON.stringify(answer));
  return answer;
}
const act = (body: object) => call("/api/action", body);
async function until(check: (state: any) => unknown) {
  for (let i = 0; i < 100; i++) {
    const state = await call("/api/state").catch(() => null);
    if (state && check(state)) return state.trial;
    await sleep(200);
  }
  throw new Error(`timed out: ${check}`);
}

console.log("STUB-UP");
await until((state) => state.access);
const { access } = await call("/api/pair", {});
console.log(`CODE ${access.code}`);
await until((state) => state.access.state === "active");

await act({ type: "setup", phone: "android", version: "25.12.1", name: NAME });
await act({ type: "answer", answers: ANSWERS });

// K1: declined.
await act({ type: "start" });
await until((state) => state.trial.run?.phase === "qr");
stub.phone.scan({ display_name: NAME });
await until((state) => state.trial.run?.phase === "scanned");
stub.phone.decline();
assert.equal((await until((state) => !state.trial.run)).ended.outcome, "declined");
await act({ type: "answer", answers: ANSWERS });

// K3: a second scan, then confirmed by mistake.
await act({ type: "start" });
stub.phone.askSecondScan();
await until((state) => state.trial.run?.layer === 2);
stub.phone.scan({ display_name: NAME });
stub.phone.confirm();
const { ended } = await until((state) => !state.trial.run);
assert.deepEqual([ended.outcome, ended.logout], ["confirmed_by_mistake", "ok"]);
assert.equal(stub.sessions.size, 0);
await act({ type: "answer", answers: ANSWERS });

// K2: the container is stopped on the confirm screen, and the phone confirms after that.
await act({ type: "start" });
stub.phone.scan({ display_name: NAME });
await until((state) => state.trial.run?.phase === "scanned");
console.log("STOP-NOW");
await sleep(4_000);
stub.phone.confirm();
for (let i = 0; i < 50 && !stub.paths().includes("GET jr.chat.zalo.me/jr/setsid"); i++) await sleep(200);
await sleep(500);
assert.equal(stub.sessions.size, 0);
assert.equal(stub.paths().filter((path) => path.endsWith("/account/logout")).length, 2);
assert.ok(!stub.paths().some((path) => path.includes("checksession")));
console.log("DONE");
process.exit(0);
