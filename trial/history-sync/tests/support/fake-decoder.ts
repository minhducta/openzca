/**
 * A tiny WebAssembly module with the exports zca-js wants from Zalo's libzproto. Making a key returns two
 * 4-byte arrays. With `needsCodegen` it first asks for `new Function("")`, as wasm-bindgen modules may.
 */
const u = (n: number): number[] => (n < 128 ? [n] : [(n & 127) | 128, ...u(n >> 7)]);
const vec = (items: number[][]) => [...u(items.length), ...items.flat()];
const str = (s: string) => [...u(s.length), ...Buffer.from(s)];
const section = (id: number, body: number[]) => [id, ...u(body.length), ...body];

const I32 = 0x7f;
const type = (params: number, results: number) => [0x60, ...vec(Array(params).fill([I32])), ...vec(Array(results).fill([I32]))];

export function buildDecoder(needsCodegen: boolean): Uint8Array {
  const imports = ["__wbg_newwithlength_0123456789abcdef", "__wbg_newnoargs_0123456789abcdef"];
  const importTypes = [
    [1, 1],
    [2, 1],
  ] as const;

  const nothing = [0x0b];
  const zero = [0x41, 0, 0x0b];
  const array = [0x41, 4, 0x10, 0, 0x0b]; // newwithlength(4)
  const codegen = [0x41, 0, 0x41, 0, 0x10, 1, 0x1a, 0x0b]; // newnoargs(0, 0), drop

  const functions: [string, number, number, number[]][] = [
    ["__wbindgen_add_to_stack_pointer", 1, 1, [0x41, 16, 0x0b]],
    ["zprotoEd25519GenerateKeyPair", 1, 0, needsCodegen ? codegen : nothing],
    ["zprotoed25519keypair_publicKey", 1, 1, array],
    ["zprotoed25519keypair_privateKey", 1, 1, array],
    ["__wbg_zprotoed25519keypair_free", 2, 0, nothing],
    ["zprotoSync2DecryptMetadata", 13, 0, nothing],
    ["zprotosyncmetadatadecrypted_sessionId", 1, 1, array],
    ["zprotosyncmetadatadecrypted_plaintext", 1, 1, array],
    ["zprotosyncmetadatadecrypted_senderIdentity", 1, 1, array],
    ["zprotosyncmetadatadecrypted_sessionRecord", 1, 1, array],
    ["__wbg_zprotosyncmetadatadecrypted_free", 2, 0, nothing],
    ["zprotoSync2DecryptMessage", 5, 0, nothing],
    ["zprotosyncmessagedecrypted_sessionId", 1, 1, array],
    ["zprotosyncmessagedecrypted_plaintext", 1, 1, array],
    ["__wbg_zprotosyncmessagedecrypted_free", 2, 0, nothing],
    ["__wbindgen_malloc", 2, 1, zero],
    ["__wbindgen_free", 3, 0, nothing],
    ["__wbindgen_exn_store", 1, 0, nothing],
  ];

  const types = [...importTypes.map(([p, r]) => type(p, r)), ...functions.map(([, p, r]) => type(p, r))];
  return new Uint8Array([
    ...[0, 0x61, 0x73, 0x6d, 1, 0, 0, 0],
    ...section(1, vec(types)),
    ...section(2, vec(imports.map((name, i) => [...str("wbg"), ...str(name), 0, ...u(i)]))),
    ...section(3, vec(functions.map((_, i) => u(i + imports.length)))),
    ...section(5, vec([[0, 1]])),
    ...section(7, vec([[...str("memory"), 2, 0], ...functions.map(([name], i) => [...str(name), 0, ...u(i + imports.length)])])),
    ...section(10, vec(functions.map(([, , , code]) => [...u(code.length + 1), 0, ...code]))),
  ]);
}
