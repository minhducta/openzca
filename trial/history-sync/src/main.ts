import { codegenBlocked } from "./codegen.ts";
import { startAdmin, adminSocketPath } from "./admin.ts";
import { readHubUids } from "./hub-uids.ts";
import { FIREFOX_UA } from "./kinds.ts";
import { runScan } from "./login.ts";
import { createEgress } from "./net.ts";
import { createPairing } from "./pairing.ts";
import { createRecorder } from "./results.ts";
import { createPageServer } from "./server.ts";
import { openSession } from "./session.ts";
import { LOGIN_KINDS } from "./steps-b.ts";
import { createTrial } from "./trial.ts";
import { createTrialB } from "./trial-b.ts";
import { loadZProto, newContext } from "./zca.ts";

/** Compose stops the container after 30 s. */
const SHUTDOWN_MS = 25_000;

const record = createRecorder();

// An error message may hold a raw answer of Zalo: only the fact is printed.
const crash = () => {
  record("crash", { code: "uncaught" });
  process.exit(1);
};
process.on("uncaughtException", crash);
process.on("unhandledRejection", crash);

function configError(problem: string): never {
  // Names of settings only, never their values.
  process.stderr.write(`config: ${problem}\n`);
  record("crash", { code: "startup" });
  process.exit(2);
}

function setting(name: string): string {
  return process.env[name] || configError(`${name} is missing`);
}

function hubNames(): string[] {
  try {
    const value: unknown = JSON.parse(setting("HUB_CHANNEL_NAMES"));
    if (Array.isArray(value) && value.every((name) => typeof name === "string" && name.trim())) return value;
  } catch {
    // reported below
  }
  return configError('HUB_CHANNEL_NAMES must be a JSON array of names, "[]" when the hub has no personal channel');
}

const publicOrigin = setting("PUBLIC_ORIGIN");
if (!URL.canParse(publicOrigin) || new URL(publicOrigin).origin !== publicOrigin) {
  configError("PUBLIC_ORIGIN must be an origin such as https://example.org, without a path");
}
if (!codegenBlocked()) configError("node must run with --disallow-code-generation-from-strings");

const egress = createEgress(setting("EGRESS_PROXY"));
const pairing = createPairing();

function partA() {
  return createTrial({
    record,
    hubNames: hubNames(),
    scan: (options) => runScan({ ...options, ctx: newContext(egress, options.kind.userAgent) }),
  });
}

function partB() {
  const isHubUid = readHubUids(setting("HUB_UID_HASHES")) ?? configError("HUB_UID_HASHES has the wrong form, see README.md");
  const loginKind = LOGIN_KINDS.find((kind) => kind === setting("PART_B_LOGIN"));
  return createTrialB({
    record,
    hubNames: hubNames(),
    loginKind: loginKind ?? configError(`PART_B_LOGIN must be one of ${LOGIN_KINDS.join(", ")}`),
    fetch: egress.fetch,
    loadDecoder: () => loadZProto(newContext(egress, FIREFOX_UA)),
    scan: async (options) => {
      const ctx = newContext(egress, options.kind.userAgent);
      let confirmUrl: string | null = null;
      const result = await runScan({
        ...options,
        ctx,
        keepSession: true,
        onEvent: (event) => (event.type === "confirmed" ? (confirmUrl = event.url) : options.onEvent(event)),
      });
      return { record: result, open: (signal) => openSession({ ctx, confirmUrl, egress, isHubUid, signal }) };
    },
  });
}

const part = process.env.TRIAL_PART || "A";
if (part !== "A" && part !== "B") configError("TRIAL_PART must be A or B");
const trial = part === "B" ? partB() : partA();
const server = createPageServer({
  trial,
  pairing,
  publicOrigin,
  clientIpHeader: process.env.CLIENT_IP_HEADER?.toLowerCase() || null,
});

await startAdmin(pairing, adminSocketPath(), () => record("paired"));
server.listen(Number(process.env.PORT ?? 8086), "0.0.0.0", () => record("started", { part, codegen_blocked: true }));

let stopping = false;
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    server.close();
    void trial.shutdown(SHUTDOWN_MS).then(() => process.exit(0));
  });
}
