const FAKE_URL = new URL("./fake-zca-js.mjs", import.meta.url).href;
const PLAIN_ZPROTO_URL = new URL("./plain-zproto.ts", import.meta.url).href;

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "zca-js" && context.parentURL !== FAKE_URL) {
    return { url: FAKE_URL, shortCircuit: true, format: "module" };
  }
  if (specifier.endsWith("/sync/zproto.js") && context.parentURL?.includes("/src/lib/history-sync/")) {
    return nextResolve(PLAIN_ZPROTO_URL, context);
  }
  return nextResolve(specifier, context);
}
