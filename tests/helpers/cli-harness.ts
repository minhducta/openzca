// Runs the real CLI in a child process with zca-js replaced by tests/fixtures/fake-zca.
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const tsxEsm = pathToFileURL(path.join(repoRoot, "node_modules", "tsx", "dist", "esm", "index.mjs")).href;
const fakeRegister = pathToFileURL(path.join(repoRoot, "tests", "fixtures", "fake-zca", "register.mjs")).href;

export const FIXED_TIME = "2026-01-01T00:00:00.000Z";

export type FakeFixture = {
  ownId?: string;
  responses?: Record<string, unknown>;
  sequences?: string[];
  oldMessages?: { user?: unknown[]; group?: unknown[] };
  liveMessages?: Array<{ type: 0 | 1; data: Record<string, unknown> }>;
  loginError?: string;
  ignored551Count?: number;
  qrImage?: string;
  qrScanDelayMs?: number;
  qrDeclined?: boolean;
  delays?: Record<string, number>;
  phone?: Partial<import("./fake-phone.js").PhoneOptions> & { live?: Record<string, unknown> };
};

export type CliRun = {
  status: number | null;
  stdout: string;
  stderr: string;
  calls: Array<{ method: string; args: unknown[] }>;
};

/** Creates a temporary OPENZCA_HOME with the given profiles, each logged in with fake credentials. */
export async function makeHome(
  profiles: string[] = ["t"],
  options: { loggedIn?: boolean } = {},
): Promise<string> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "openzca-test-home-"));
  const entries: Record<string, { createdAt: string; updatedAt: string }> = {};
  for (const name of profiles) {
    entries[name] = { createdAt: FIXED_TIME, updatedAt: FIXED_TIME };
    const dir = path.join(home, "profiles", name);
    await fs.mkdir(dir, { recursive: true });
    if (options.loggedIn !== false) {
      await fs.writeFile(
        path.join(dir, "credentials.json"),
        JSON.stringify({ imei: "FAKE-IMEI-SECRET", cookie: [{ key: "zpw_sek", value: "FAKE-COOKIE-SECRET" }], userAgent: "fake-agent" }),
      );
    }
  }
  await fs.writeFile(
    path.join(home, "profiles.json"),
    `${JSON.stringify({ defaultProfile: profiles[0], profiles: entries }, null, 2)}\n`,
  );
  return home;
}

export async function runCli(
  args: string[],
  options: { home: string; fixture?: FakeFixture; env?: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<CliRun> {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "openzca-test-run-"));
  const fixturePath = path.join(scratch, "fixture.json");
  const logPath = path.join(scratch, "calls.jsonl");
  await fs.writeFile(fixturePath, JSON.stringify(options.fixture ?? {}));
  try {
    const result = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ["--import", tsxEsm, "--import", fakeRegister, path.join(repoRoot, "src", "cli.ts"), ...args],
        {
          cwd: scratch,
          env: {
            ...process.env,
            OPENZCA_HOME: options.home,
            TSX_TSCONFIG_PATH: path.join(repoRoot, "tsconfig.json"), // maps zca-js to vendor/, the cwd is elsewhere
            OPENZCA_FAKE_API: fixturePath,
            OPENZCA_FAKE_LOG: logPath,
            OPENZCA_DEBUG: "",
            OPENZCA_PROFILE: "",
            ZCA_PROFILE: "",
            OPENZCA_SEND_RETRY_COUNT: "0", OPENZCA_SEND_RETRY_DELAY_MS: "1",
            TZ: "UTC",
            ...options.env,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
      child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
      const timer = setTimeout(() => child.kill("SIGKILL"), options.timeoutMs ?? 60_000);
      child.on("error", reject);
      child.on("close", (status) => {
        clearTimeout(timer);
        resolve({ status, stdout, stderr });
      });
    });
    let calls: CliRun["calls"] = [];
    try {
      const raw = await fs.readFile(logPath, "utf8");
      calls = raw
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    } catch {
      calls = [];
    }
    return { ...result, calls };
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
}

/** Replaces run-specific paths and the per-OS "open a file" command so outputs can be compared across runs. */
export function normalizeOutput(text: string, home: string): string {
  const realHome = home.startsWith("/var/") ? `/private${home}` : home;
  return text
    .split(realHome).join("<HOME>")
    .split(home).join("<HOME>")
    .replace(/(run: )(?:xdg-open|open|start "") /g, "$1<OPEN> ")
    .replace(/\/(?:private\/)?(?:var\/folders\/[^\s'"]+?|tmp)\/openzca-[A-Za-z0-9-]+/g, "<TMP>");
}

export type SpawnedCli = {
  child: import("node:child_process").ChildProcess;
  stderr(): string;
  stdout(): string;
  /** Resolves with the first stderr match of `pattern`. */
  waitForStderr(pattern: RegExp, timeoutMs?: number): Promise<RegExpMatchArray>;
  exited: Promise<{ status: number | null; signal: NodeJS.Signals | null }>;
  cleanup(): Promise<void>;
};

/** Starts the CLI (with the fake zca-js) as a long-running child process, e.g. `serve`. */
export async function spawnCli(
  args: string[],
  options: { home: string; fixture?: FakeFixture; env?: NodeJS.ProcessEnv },
): Promise<SpawnedCli> {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "openzca-test-run-"));
  const fixturePath = path.join(scratch, "fixture.json");
  await fs.writeFile(fixturePath, JSON.stringify(options.fixture ?? {}));
  const child = spawn(
    process.execPath,
    ["--import", tsxEsm, "--import", fakeRegister, path.join(repoRoot, "src", "cli.ts"), ...args],
    {
      cwd: scratch,
      env: {
        ...process.env,
        OPENZCA_HOME: options.home,
        TSX_TSCONFIG_PATH: path.join(repoRoot, "tsconfig.json"), // maps zca-js to vendor/, the cwd is elsewhere
        OPENZCA_FAKE_API: fixturePath,
        OPENZCA_FAKE_LOG: path.join(scratch, "calls.jsonl"),
        OPENZCA_DEBUG: "",
        OPENZCA_PROFILE: "",
        ZCA_PROFILE: "",
        OPENZCA_SEND_RETRY_COUNT: "0",
        TZ: "UTC",
        ...options.env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stdout = "";
  let stderr = "";
  const waiters: Array<() => void> = [];
  child.stdout!.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
  child.stderr!.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk;
    waiters.forEach((wake) => wake());
  });
  const exited = new Promise<{ status: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on("close", (status, signal) => {
      resolve({ status, signal });
      waiters.forEach((wake) => wake());
    });
  });
  const killTimer = setTimeout(() => child.kill("SIGKILL"), 60_000);
  void exited.then(() => clearTimeout(killTimer));
  return {
    child,
    stderr: () => stderr,
    stdout: () => stdout,
    exited,
    waitForStderr(pattern, timeoutMs = 20_000) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timed out waiting for ${pattern}; stderr: ${stderr}`)), timeoutMs);
        const check = () => {
          const match = stderr.match(pattern);
          if (match) {
            clearTimeout(timer);
            resolve(match);
          } else if (child.exitCode !== null || child.signalCode !== null) {
            clearTimeout(timer);
            reject(new Error(`process exited; stderr: ${stderr}`));
          }
        };
        waiters.push(check);
        check();
      });
    },
    async cleanup() {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await exited;
      }
      await fs.rm(scratch, { recursive: true, force: true });
    },
  };
}
