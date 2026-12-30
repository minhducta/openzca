/** Guard 3, on the source itself: the harness can only log out, and never finishes a login. */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

const sources = readdirSync("src", { recursive: true, encoding: "utf8" })
  .filter((name) => name.endsWith(".ts"))
  .map((name) => ({ name, code: readFileSync(`src/${name}`, "utf8").replace(/\/\*[\s\S]*?\*\/|(?<=^|\s)\/\/.*$/gm, "") }));

test("zca-js is reached only through src/zca.ts, which takes three functions", () => {
  assert.ok(sources.length > 15);
  const imports = sources.flatMap(({ name, code }) =>
    [...code.matchAll(/(?:from|import\()\s*"([^"]*zca-js[^"]*)"/g)].map((m) => `${name}: ${m[1]!.split("/dist/")[1]}`),
  );
  assert.deepEqual(imports.sort(), ["zca.ts: context.js", "zca.ts: sync/zproto.js", "zca.ts: utils.js"]);
});

test("no request finishes a login, sends a message or changes a friend or a group", () => {
  // Every literal path or host the code can ask for. A new one has to be added here on purpose.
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
    "https://id.zalo.me/account/logout",
    "https://id.zalo.me/jr/logout-token",
    "https://zalo.me/pc",
  ]);
  for (const { name, code } of sources) assert.doesNotMatch(code, /checksession|loginQR|new Zalo\b|sendMessage/, name);
});
