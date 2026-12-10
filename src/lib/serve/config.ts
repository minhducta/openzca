// `zca serve` options: flags first, then OPENZCA_SERVE_* variables, then defaults.
import path from "node:path";
import { assertProfileName } from "../store.js";
import { loadTokenFile, tokenFromEnv, type TokenEntry } from "./tokens.js";

export type ServeConfig = {
  host: string;
  port: number;
  /** Listen on a Unix socket instead of TCP. */
  socketPath?: string;
  /** Profiles the server may use; undefined = all profiles. */
  profiles?: string[];
  tokens: TokenEntry[];
  /** Development only: no token check (loopback TCP or Unix socket). */
  noAuth: boolean;
  /** Server-side files accepted as media paths must be under this directory. */
  mediaRoot?: string;
  bodyLimit: number;
  uploadLimit: number;
  requestTimeoutMs: number;
  writeIntervalMs: number;
  queueMax: number;
  readConcurrency: number;
  jobTtlMs: number;
  loginTimeoutMs: number;
  shutdownTimeoutMs: number;
  /** Allow media URLs that resolve to private, loopback or link-local addresses. */
  allowPrivateUrls: boolean;
};

export type ServeCliOptions = {
  host?: string;
  port?: string;
  socket?: string;
  profiles?: string;
  tokenFile?: string;
  mediaRoot?: string;
  auth?: boolean;
};

function intFromEnv(env: NodeJS.ProcessEnv, name: string, fallback: number, min = 0): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < min) {
    throw new Error(`${name} must be an integer >= ${min}.`);
  }
  return parsed;
}

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "localhost" || normalized === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(normalized);
}

export async function resolveServeConfig(
  options: ServeCliOptions,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ServeConfig> {
  const host = options.host?.trim() || env.OPENZCA_SERVE_HOST?.trim() || "127.0.0.1";
  const portRaw = options.port?.trim() || env.OPENZCA_SERVE_PORT?.trim() || "8787";
  const port = Number.parseInt(portRaw, 10);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error(`Invalid port: ${portRaw}`);
  }
  const socketRaw = options.socket?.trim() || env.OPENZCA_SERVE_SOCKET?.trim();
  const socketPath = socketRaw ? path.resolve(socketRaw) : undefined;

  const profilesRaw = options.profiles ?? env.OPENZCA_SERVE_PROFILES;
  let profiles: string[] | undefined;
  if (profilesRaw && profilesRaw.trim()) {
    profiles = Array.from(new Set(profilesRaw.split(",").map((item) => item.trim()).filter(Boolean)));
    for (const name of profiles) assertProfileName(name);
  }

  const tokenFile = options.tokenFile?.trim() || env.OPENZCA_SERVE_TOKEN_FILE?.trim();
  const tokens: TokenEntry[] = [...tokenFromEnv(env.OPENZCA_SERVE_TOKEN)];
  if (tokenFile) {
    tokens.push(...(await loadTokenFile(path.resolve(tokenFile))));
  }
  const noAuth = options.auth === false;

  if (noAuth && tokens.length > 0) {
    throw new Error("--no-auth cannot be combined with a token (OPENZCA_SERVE_TOKEN or --token-file).");
  }
  if (!socketPath) {
    if (noAuth && !isLoopbackHost(host)) {
      throw new Error(`--no-auth is only allowed on a loopback host, not ${host}.`);
    }
    if (!noAuth && tokens.length === 0) {
      throw new Error(
        "A token is required to serve over TCP: set OPENZCA_SERVE_TOKEN or --token-file " +
          "(or use --socket, or --no-auth on a loopback host for development).",
      );
    }
  }

  const mediaRootRaw = options.mediaRoot?.trim() || env.OPENZCA_SERVE_MEDIA_ROOT?.trim();

  return {
    host,
    port,
    socketPath,
    profiles,
    tokens,
    noAuth,
    mediaRoot: mediaRootRaw ? path.resolve(mediaRootRaw) : undefined,
    bodyLimit: intFromEnv(env, "OPENZCA_SERVE_BODY_LIMIT", 1024 * 1024, 1),
    uploadLimit: intFromEnv(env, "OPENZCA_SERVE_UPLOAD_LIMIT", 50 * 1024 * 1024, 1),
    requestTimeoutMs: intFromEnv(env, "OPENZCA_SERVE_REQUEST_TIMEOUT_MS", 130_000, 1),
    writeIntervalMs: intFromEnv(env, "OPENZCA_SERVE_WRITE_INTERVAL_MS", 300),
    queueMax: intFromEnv(env, "OPENZCA_SERVE_QUEUE_MAX", 100, 1),
    readConcurrency: intFromEnv(env, "OPENZCA_SERVE_READ_CONCURRENCY", 4, 1),
    jobTtlMs: intFromEnv(env, "OPENZCA_SERVE_JOB_TTL_MS", 60 * 60 * 1000, 1),
    loginTimeoutMs: intFromEnv(env, "OPENZCA_SERVE_LOGIN_TIMEOUT_MS", 180_000, 1),
    shutdownTimeoutMs: intFromEnv(env, "OPENZCA_SERVE_SHUTDOWN_TIMEOUT_MS", 30_000, 0),
    allowPrivateUrls: /^(1|true|yes|on)$/i.test(env.OPENZCA_SERVE_ALLOW_PRIVATE_URLS?.trim() ?? ""),
  };
}
