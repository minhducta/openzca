import { runScan, type ScanEvent, type ScanLimits } from "../../src/login.ts";
import { QR_KINDS, type QrKindId } from "../../src/kinds.ts";
import { checkName } from "../../src/names.ts";
import type { Egress } from "../../src/net.ts";
import { newContext } from "../../src/zca.ts";
import type { StubZalo } from "./stub-zalo.ts";

export const ACCOUNT = "Tài Khoản Thử";
export const HUB = "Kênh Bán Hàng";
export const FAST: ScanLimits = { scanMs: 2_000, confirmMs: 2_000, requestMs: 2_000, pauseMs: 2 };

/** In-process egress: nothing leaves the test. */
export const stubEgress = (stub: StubZalo) => ({ fetch: stub.fetch, agent: undefined }) as unknown as Egress;

export async function until(check: () => unknown, ms = 3_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${check}`);
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
}

export function scan(
  stub: StubZalo,
  kind: QrKindId = "K3",
  extra: { onEvent?: (event: ScanEvent) => void; signal?: AbortSignal; limits?: Partial<ScanLimits>; account?: string } = {},
) {
  const events: ScanEvent[] = [];
  const done = runScan({
    kind: QR_KINDS[kind],
    ctx: newContext(stubEgress(stub), QR_KINDS[kind].userAgent),
    checkName: (name) => checkName(extra.account ?? ACCOUNT, name, [HUB]),
    onEvent: (event) => {
      events.push(event);
      extra.onEvent?.(event);
    },
    signal: extra.signal ?? new AbortController().signal,
    limits: { ...FAST, ...extra.limits },
  });
  return { events, done };
}

/** What reaches stdout and stderr. It is passed on: the test runner reports its results on stdout too. */
export function listenToOutput() {
  const streams = [process.stdout, process.stderr];
  const originals = streams.map((stream) => stream.write);
  let seen = "";
  streams.forEach((stream, i) => {
    stream.write = function (this: typeof stream, chunk: unknown, ...rest: unknown[]) {
      seen += typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("latin1");
      return (originals[i] as (...args: unknown[]) => boolean).call(stream, chunk, ...rest);
    } as typeof stream.write;
  });
  return { text: () => seen, restore: () => streams.forEach((stream, i) => (stream.write = originals[i]!)) };
}
