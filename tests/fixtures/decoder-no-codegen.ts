// Run with --disallow-code-generation-from-strings by tests/zca-js-decoder.test.ts.
import { instantiateZProto } from "../../vendor/zca-js/src/sync/zproto.js";
import { buildDecoder, randomKeyThroughGlobal } from "../helpers/fake-decoder.js";

let blocked = "not blocked";
try {
  new Function("return 1");
} catch (error) {
  blocked = (error as Error).name;
}
const decoder = instantiateZProto(buildDecoder({ publicKey: randomKeyThroughGlobal("GLOBAL_THIS") }));
console.log(blocked, decoder.generateKeyPair().publicKey.length);
