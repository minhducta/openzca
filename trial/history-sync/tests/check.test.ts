import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { codegenBlocked } from "../src/codegen.ts";
import type { StubOptions } from "./support/stub-zalo.ts";

test("the tests themselves run with code generation blocked", () => assert.equal(codegenBlocked(), true));

/** zca-js keeps a loaded decoder for the life of the process, so each case gets its own. */
function check(options: StubOptions, flag = true) {
  const script = `
    import { runCheck } from "./src/check.ts";
    import { createStubZalo } from "./tests/support/stub-zalo.ts";
    const stub = createStubZalo(${JSON.stringify(options)});
    const lines = [];
    const code = await runCheck({ fetch: stub.fetch }, (line) => lines.push(line));
    console.log(JSON.stringify({ code, lines, paths: stub.paths() }));`;
  const args = [...(flag ? ["--disallow-code-generation-from-strings"] : []), "--input-type=module", "-e", script];
  return JSON.parse(execFileSync(process.execPath, args, { encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "" } }));
}

test("all good: the login page answers, the decoder loads, its SHA-256 is printed", () => {
  const { code, lines, paths } = check({});
  assert.equal(code, 0);
  assert.equal(lines[1].version, "9.8.7");
  assert.match(lines[2].sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual([lines[2].ok, lines[2].needs_codegen], [true, false]);
  assert.ok(paths.every((p: string) => p.startsWith("GET ")), "no code is asked for, no login starts");
});

test("a decoder that needs `new Function` is told apart: stop and ask", () => {
  const { code, lines } = check({ decoder: "needs_codegen" });
  assert.equal(code, 3);
  assert.deepEqual([lines[2].ok, lines[2].needs_codegen], [false, true]);
  assert.match(lines[2].sha256, /^[0-9a-f]{64}$/);
});

test("a missing decoder or a changed login page fails", () => {
  assert.equal(check({ decoder: "missing" }).code, 1);
  assert.equal(check({ loginPage: "changed" }).code, 1);
});

test("without the Node flag nothing is contacted", () => {
  const { code, paths } = check({}, false);
  assert.deepEqual([code, paths], [1, []]);
});
