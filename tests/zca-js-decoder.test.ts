// What Zalo's decoder module can reach through the vendored zca-js. The modules here are our own (fake-decoder.ts).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mock, test } from "node:test";
import { fileURLToPath } from "node:url";
import { splitChunks } from "../vendor/zca-js/src/sync/session.js";
import { createSandboxGlobal, instantiateZProto, loadZProto } from "../vendor/zca-js/src/sync/zproto.js";
import {
  buildDecoder,
  NAMED_RUNTIME,
  op,
  randomKeyThroughGlobal,
  randomKeyThroughRequire,
} from "./helpers/fake-decoder.js";

const publicKey = (body: number[]) => instantiateZProto(buildDecoder({ publicKey: body })).generateKeyPair().publicKey;
const DOORS = {
  global: op.call("__wbg_static_accessor_GLOBAL_88a902d13a557d07"),
  globalThis: op.call("__wbg_static_accessor_GLOBAL_THIS_56578be7e9f832b0"),
  "require()": [
    ...op.call("__wbg_require_60cc747a6bc5215a"),
    ...op.i32(128),
    ...op.i32(128),
    ...op.call("__wbg_call_7cccdd69e0791ae2"),
  ],
};

test("random bytes work through every door", () => {
  const bodies = [randomKeyThroughGlobal("GLOBAL"), randomKeyThroughGlobal("GLOBAL_THIS"), randomKeyThroughRequire];
  for (const body of bodies) {
    const [a, b] = [publicKey(body), publicKey(body)];
    assert.equal(a.length, 32);
    assert.ok(a.some((byte) => byte !== 0));
    assert.notDeepEqual(a, b);
  }
});

for (const [name, door] of Object.entries(DOORS)) {
  test(`${name}: no process behind it, and it cannot be written to`, () => {
    // The key is one byte long when `door.process` is undefined.
    const probe = [
      ...door,
      ...op.call("__wbg_process_dc0fbacc7c1c06f7"),
      ...op.call("__wbindgen_is_undefined"),
      ...op.call("__wbg_newwithlength_a381634e90c276d4"),
    ];
    assert.equal(publicKey(probe).length, 1);

    // door["null"] = true (129 and 130 are the fixed table entries of null and true)
    const write = [...door, ...op.i32(129), ...op.i32(130), ...op.call("__wbg_set_3f1d0b984ed272ed"), ...op.i32(128)];
    assert.throws(() => publicKey(write), /not extensible/);
    assert.ok(!("null" in globalThis));
  });
}

test("the objects handed over hold the random functions only, frozen and without a prototype", () => {
  const { global, require } = createSandboxGlobal();
  const random = require() as unknown as Record<string, (target: unknown) => void>;
  assert.deepEqual(Reflect.ownKeys(global), ["crypto"]);
  assert.equal(global.crypto as unknown, random);
  assert.deepEqual(Reflect.ownKeys(random), ["getRandomValues", "randomFillSync"]);
  for (const value of [global, require, random, random.getRandomValues, random.randomFillSync]) {
    assert.ok(Object.isFrozen(value));
    assert.equal(Object.getPrototypeOf(value), null);
  }
  assert.throws(() => random.getRandomValues!({ length: 4 }), TypeError);
});

test("newnoargs throws, and the instance is not used again", () => {
  const onGenerate = [...op.i32(0), ...op.i32(0), ...op.call("__wbg_newnoargs_105ed471475aaf50"), ...op.drop];
  const zproto = instantiateZProto(buildDecoder({ onGenerate }));
  assert.throws(() => zproto.generateKeyPair(), /newnoargs/);
  assert.equal(zproto.trapped, true);
  assert.throws(() => zproto.generateKeyPair(), /unusable/);
});

test("the module's SHA-256 is logged on stderr, never its address", async () => {
  const bytes = buildDecoder({ publicKey: randomKeyThroughGlobal("GLOBAL_THIS") });
  const pages: Record<string, BodyInit> = {
    "https://chat.zalo.me/": '<script src="sync-v2-worker.0a1b2c.js"></script>',
    "https://chat.zalo.me/sync-v2-worker.0a1b2c.js": 'load("libs/libzproto_wasm_bg.0a1b2c.wasm")',
    "https://chat.zalo.me/libs/libzproto_wasm_bg.0a1b2c.wasm": bytes as BodyInit,
  };
  const ctx = {
    userAgent: "fake-agent",
    options: { logging: false, polyfill: async (url: string) => new Response(pages[url]) },
  };
  const stderr = mock.method(console, "error", () => {});
  const stdout = mock.method(console, "log", () => {});
  try {
    const zproto = await loadZProto(ctx as never);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    assert.equal(zproto.info.sha256, sha256);
    assert.deepEqual(
      stderr.mock.calls.map((call) => call.arguments),
      [[`[openzca] libzproto module sha256=${sha256} bytes=${bytes.length}`]],
    );
    assert.equal(stdout.mock.callCount(), 0);
  } finally {
    mock.restoreAll();
  }
});

test("works when the process may not run code from text", () => {
  const run = spawnSync(
    process.execPath,
    [
      "--disallow-code-generation-from-strings",
      "--import",
      import.meta.resolve("tsx"),
      fileURLToPath(new URL("./fixtures/decoder-no-codegen.ts", import.meta.url)),
    ],
    { encoding: "utf8" },
  );
  assert.equal(run.stderr, "");
  assert.equal(run.stdout, "EvalError 32\n");
});

// From here on: what the two upstream fixes changed.
test("finds the runtime functions whatever number the build gives them", () => {
  const runtime = (order: Record<number, { params: number; result?: boolean }>) =>
    instantiateZProto(
      buildDecoder({ runtime: Object.fromEntries(Object.entries(order).map(([n, fn]) => [`__wbindgen_export_${n}`, fn])) }),
    ).info.runtime;
  const exnStore = { params: 1 };
  const malloc = { params: 2, result: true };
  const free = { params: 3 };
  const realloc = { params: 4, result: true };
  assert.deepEqual(runtime({ 0: exnStore, 1: malloc, 2: realloc, 3: free }), {
    malloc: "__wbindgen_export_1",
    free: "__wbindgen_export_3",
    exnStore: "__wbindgen_export_0",
  });
  assert.deepEqual(runtime({ 0: exnStore, 1: free, 2: malloc, 3: realloc }), {
    malloc: "__wbindgen_export_2",
    free: "__wbindgen_export_1",
    exnStore: "__wbindgen_export_0",
  });
  assert.throws(() => runtime({ 0: exnStore, 1: malloc, 2: malloc, 3: free }), /cannot identify the malloc export/);
});

test("binds newer names of the standard functions and refuses unknown ones", () => {
  const known = ["__wbindgen_error_new", "__wbg___wbindgen_throw_b855445ff6a94295", "__wbg_new_from_slice_f9c22b9153b26992"];
  assert.ok(instantiateZProto(buildDecoder({ extraImports: known, runtime: NAMED_RUNTIME })));
  for (const name of ["__wbg_somethingNew_0123456789abcdef", "__wbg_new_0123456789abcdef"]) {
    assert.throws(() => instantiateZProto(buildDecoder({ extraImports: [name] })), /unknown import/);
  }
});

test("splits a sync file into its chunks and refuses a cut one", () => {
  const file = Uint8Array.of(9, /* offset */ 2, 0, 0, 0, 7, 8, 0, 0, 0, 0, 1, 0, 0, 0, 5).subarray(1);
  assert.deepEqual(splitChunks(file).map((chunk) => [...chunk]), [[7, 8], [], [5]]);
  assert.throws(() => splitChunks(file.subarray(0, 5)), /truncated chunk/);
});
