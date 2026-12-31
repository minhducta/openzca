// Tiny WebAssembly modules with the exports zca-js wants from Zalo's libzproto. Zalo's own module is never used.

const u = (n: number): number[] => (n < 128 ? [n] : [(n & 127) | 128, ...u(n >> 7)]);
const vec = (items: number[][]) => [...u(items.length), ...items.flat()];
const str = (s: string) => [...u(Buffer.byteLength(s)), ...Buffer.from(s)];
const section = (id: number, body: number[]) => [id, ...u(body.length), ...body];
const I32 = 0x7f;

/** Signatures of the imports a test module may call: [parameters, results]. The names are the real ones. */
const IMPORTS = {
  __wbg_newwithlength_a381634e90c276d4: [1, 1],
  __wbg_newnoargs_105ed471475aaf50: [2, 1],
  __wbg_static_accessor_GLOBAL_88a902d13a557d07: [0, 1],
  __wbg_static_accessor_GLOBAL_THIS_56578be7e9f832b0: [0, 1],
  __wbg_require_60cc747a6bc5215a: [0, 1],
  __wbg_call_7cccdd69e0791ae2: [3, 1],
  __wbg_crypto_574e78ad8b13b65f: [1, 1],
  __wbg_process_dc0fbacc7c1c06f7: [1, 1],
  __wbg_getRandomValues_b8f5dbd5f3995a9e: [2, 0],
  __wbg_randomFillSync_ac0988aba3254290: [2, 0],
  __wbg_set_3f1d0b984ed272ed: [3, 0],
  __wbindgen_is_undefined: [1, 1],
  __wbindgen_object_clone_ref: [1, 1],
} as const;
type ImportName = keyof typeof IMPORTS;
const NAMES = Object.keys(IMPORTS) as ImportName[];

/** Instructions for the test bodies below. */
export const op = {
  call: (name: ImportName) => [0x10, ...u(NAMES.indexOf(name))],
  /** Numbers up to 63, or two-byte ones up to 8191. */
  i32: (n: number) => [0x41, ...(n < 64 ? [n] : [(n & 127) | 128, n >> 7])],
  set: (local: 0 | 1) => [0x21, local + 1],
  get: (local: 0 | 1) => [0x20, local + 1],
  drop: [0x1a],
};

type Fn = { params: number; result?: boolean; body?: number[] };
export type DecoderSpec = {
  /** Runs when a key pair is made. */
  onGenerate?: number[];
  /** Returns the public key: an index in the object table. Two locals are available. */
  publicKey?: number[];
  runtime?: Record<string, Fn>;
  extraImports?: string[];
};

export const NAMED_RUNTIME: Record<string, Fn> = {
  __wbindgen_malloc: { params: 2, result: true },
  __wbindgen_free: { params: 3 },
  __wbindgen_exn_store: { params: 1 },
};

export function buildDecoder(spec: DecoderSpec = {}): Uint8Array {
  const newArray = [...op.i32(4), ...op.call("__wbg_newwithlength_a381634e90c276d4")];
  const getter: Fn = { params: 1, result: true, body: newArray };
  const exports: Record<string, Fn> = {
    __wbindgen_add_to_stack_pointer: { params: 1, result: true, body: op.i32(16) },
    zprotoEd25519GenerateKeyPair: { params: 1, body: spec.onGenerate },
    zprotoed25519keypair_publicKey: { params: 1, result: true, body: spec.publicKey ?? newArray },
    zprotoed25519keypair_privateKey: getter,
    __wbg_zprotoed25519keypair_free: { params: 2 },
    zprotoSync2DecryptMetadata: { params: 13 },
    zprotosyncmetadatadecrypted_sessionId: getter,
    zprotosyncmetadatadecrypted_plaintext: getter,
    zprotosyncmetadatadecrypted_senderIdentity: getter,
    zprotosyncmetadatadecrypted_sessionRecord: getter,
    __wbg_zprotosyncmetadatadecrypted_free: { params: 2 },
    zprotoSync2DecryptMessage: { params: 5 },
    zprotosyncmessagedecrypted_sessionId: getter,
    zprotosyncmessagedecrypted_plaintext: getter,
    __wbg_zprotosyncmessagedecrypted_free: { params: 2 },
    ...(spec.runtime ?? NAMED_RUNTIME),
  };

  const imports = [
    ...NAMES.map((name) => ({ name: name as string, params: IMPORTS[name][0] as number, results: IMPORTS[name][1] as number })),
    ...(spec.extraImports ?? []).map((name) => ({ name, params: 0, results: 0 })),
  ];
  const functions = Object.entries(exports);
  const type = (params: number, results: number) => [
    0x60,
    ...vec(Array(params).fill([I32])),
    ...vec(Array(results).fill([I32])),
  ];
  const code = ({ result, body }: Fn) => {
    const locals = [1, 2, I32]; // two i32 locals, numbered after the parameter of the one-parameter exports
    const full = [...locals, ...(body ?? (result ? op.i32(0) : [])), 0x0b];
    return [...u(full.length), ...full];
  };
  return new Uint8Array([
    ...[0, 0x61, 0x73, 0x6d, 1, 0, 0, 0],
    ...section(1, vec([...imports.map((i) => type(i.params, i.results)), ...functions.map(([, f]) => type(f.params, f.result ? 1 : 0))])),
    ...section(2, vec(imports.map(({ name }, i) => [...str("wbg"), ...str(name), 0, ...u(i)]))),
    ...section(3, vec(functions.map((_, i) => u(i + imports.length)))),
    ...section(5, vec([[0, 1]])),
    ...section(7, vec([[...str("memory"), 2, 0], ...functions.map(([name], i) => [...str(name), 0, ...u(i + imports.length)])])),
    ...section(10, vec(functions.map(([, f]) => code(f)))),
  ]);
}

/** A module that takes 32 random bytes the way getrandom does in a browser: `globalThis.crypto.getRandomValues`. */
export const randomKeyThroughGlobal = (door: "GLOBAL" | "GLOBAL_THIS"): number[] => [
  ...op.i32(32), ...op.call("__wbg_newwithlength_a381634e90c276d4"), ...op.set(0),
  ...op.call(door === "GLOBAL" ? "__wbg_static_accessor_GLOBAL_88a902d13a557d07" : "__wbg_static_accessor_GLOBAL_THIS_56578be7e9f832b0"),
  ...op.call("__wbg_crypto_574e78ad8b13b65f"), ...op.get(0), ...op.call("__wbg_getRandomValues_b8f5dbd5f3995a9e"),
  ...op.get(0),
];

/** …and the way it does on Node.js: `require("crypto").randomFillSync`. */
export const randomKeyThroughRequire: number[] = [
  ...op.i32(32), ...op.call("__wbg_newwithlength_a381634e90c276d4"), ...op.set(0),
  ...op.call("__wbg_require_60cc747a6bc5215a"), ...op.i32(128), ...op.i32(128), ...op.call("__wbg_call_7cccdd69e0791ae2"),
  ...op.get(0), ...op.call("__wbindgen_object_clone_ref"), ...op.call("__wbg_randomFillSync_ac0988aba3254290"),
  ...op.get(0),
];
