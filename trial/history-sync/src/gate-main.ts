import { lookup } from "node:dns/promises";
import { createForwarder, createProxy } from "./gate.ts";

const harness = process.env.HARNESS_HOST ?? "harness";
const port = Number(process.env.PORT ?? 8086);
const proxyPort = Number(process.env.PROXY_PORT ?? 3128);

const crash = () => {
  process.stdout.write('{"event":"crash"}\n');
  process.exit(1);
};
process.on("uncaughtException", crash);
process.on("unhandledRejection", crash);

const sameAddress = (a: string, b: string) => a.replace(/^::ffff:/, "") === b.replace(/^::ffff:/, "");

createProxy({
  log: (line) => process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), ...line })}\n`),
  allowClient: async (from) => (await lookup(harness, { all: true })).some(({ address }) => sameAddress(address, from)),
}).listen(proxyPort);
createForwarder(harness, port).listen(port);

for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => process.exit(0));
