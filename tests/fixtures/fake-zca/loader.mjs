const FAKE_URL = new URL("./fake-zca-js.mjs", import.meta.url).href;

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "zca-js" && context.parentURL !== FAKE_URL) {
    return { url: FAKE_URL, shortCircuit: true, format: "module" };
  }
  return nextResolve(specifier, context);
}
