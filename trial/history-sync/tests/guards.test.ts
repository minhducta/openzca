/** Guard 3, on the source itself: only session.ts finishes a login, and nothing sends or changes anything. */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { API } from "../vendor/zca-js/dist/zalo.js";

// Comments start a line or follow a space; `*/*` in an Accept header is not one.
const stripComments = (code: string) => code.replace(/^\s*\/\*[\s\S]*?\*\/|(?<=^|\s)\/\/.*$/gm, "");
const sources = readdirSync("src", { recursive: true, encoding: "utf8" })
  .filter((name) => name.endsWith(".ts"))
  .map((name) => ({ name, code: stripComments(readFileSync(`src/${name}`, "utf8")) }));
const codeOf = (name: string) => sources.find((s) => s.name === name)!.code;

test("the comment filter does not swallow code", () => {
  assert.equal(stripComments('a("*/*");\nb("https://x.example/*");\n/** note */\nc(); // d'), 'a("*/*");\nb("https://x.example/*");\n\nc(); ');
});

test("zca-js is reached only through src/zca.ts", () => {
  assert.ok(sources.length > 30);
  const imports = sources.flatMap(({ name, code }) =>
    [...code.matchAll(/(?:from|import\()\s*"([^"]*zca-js[^"]*)"/g)].map((m) => `${name}: ${m[1]!.split("/dist/")[1]}`),
  );
  assert.deepEqual(imports.sort(), [
    "zca.ts: apis/listen.js",
    "zca.ts: context.js",
    "zca.ts: sync/proto.js",
    "zca.ts: sync/session.js",
    "zca.ts: sync/zproto.js",
    "zca.ts: utils.js",
    "zca.ts: zalo.js",
  ]);
});

test("every address the code can ask for is on this list", () => {
  const urls = new Set(
    sources.flatMap(({ code }) => [...code.matchAll(/https?:\/\/[^\s"'`$)\\]+/g)].map((m) => m[0])),
  );
  assert.deepEqual([...urls].sort(), [
    "http://admin",
    "http://www.w3.org/2000/svg",
    "http://zaloapp.com/qr/l?tk=",
    "https://chat.zalo.me/",
    "https://example.org,",
    "https://id.zalo.me",
    "https://id.zalo.me/",
    "https://id.zalo.me/account/checksession?continue=https%3A%2F%2Fchat.zalo.me%2Findex.html",
    "https://id.zalo.me/account/logout",
    "https://id.zalo.me/account?continue=https%3A%2F%2Fchat.zalo.me%2F",
    "https://id.zalo.me/jr/logout-token",
    "https://jr.chat.zalo.me/jr/userinfo",
    "https://zalo.me/pc",
  ]);
});

test("only session.ts can finish a login, and part A does not load it", () => {
  for (const { name, code } of sources) {
    if (name !== "session.ts") assert.doesNotMatch(code, /checksession\?|new Zalo\b/, name);
    assert.doesNotMatch(code, /loginQR\(/, name);
  }
  assert.doesNotMatch(codeOf("trial.ts") + codeOf("login.ts"), /session\.ts/);
});

test("of the whole zca-js api only three reading calls are used, and none that sends or changes", () => {
  const session = codeOf("session.ts");
  const used = new Set([...session.matchAll(/\bapi\s*\.\s*(\w+)/g)].map((m) => m[1]!));
  assert.deepEqual([...used].sort(), ["decryptGlobalID", "getContext", "getGroupInfo", "getUserInfo", "listener"]);
  assert.doesNotMatch(session, /\bapi\s*\[|=\s*api\b(?!\.)|\(api\b|\bapi,|return api\b/, "the api object itself goes nowhere");

  const context = {
    API_VERSION: 1,
    API_TYPE: 1,
    secretKey: "k",
    uid: "1",
    cookie: { getCookieStringSync: () => "" },
    userAgent: "t",
    options: {},
    settings: { features: { socket: { retries: {} } } },
    extraVer: {},
    loginInfo: {},
  };
  const map = new Proxy({}, { get: () => ["https://a.invalid"] });
  const api = new API(context as never, map as never, ["wss://a.invalid"]);
  const calls = Object.keys(api).filter((name) => typeof (api as unknown as Record<string, unknown>)[name] === "function");
  assert.ok(calls.length > 100 && calls.includes("sendMessage") && calls.includes("removeFriend"));
  for (const call of calls.filter((name) => !used.has(name))) {
    for (const { name, code } of sources) assert.doesNotMatch(code, new RegExp(`\\.\\s*${call}\\s*\\(`), `${call} in ${name}`);
  }
});

test("over the socket: the control queues, old messages, and what the sync itself sends", () => {
  const all = sources.map((s) => s.code).join("\n");
  assert.deepEqual([...all.matchAll(/sendWs\([^)]*\)/g)].map((m) => m[0]), ["sendWs({ version: 1, cmd: 603, subCmd, data }, false)"]);
  assert.equal([...all.matchAll(/\.sendRequest\(/g)].length, 1);
  assert.match(codeOf("sync.ts"), /listener\.sendRequest\(cmd, subCmd, data, timeout\)/);
});
