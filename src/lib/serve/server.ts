// `zca serve`: a long-running HTTP API over the same operations as the CLI.
import fs from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import net from "node:net";
import type { API } from "zca-js";
import { loginWithQrHeadless, loginWithStoredCredentials, type HeadlessQrLoginHooks } from "../client.js";
import { closeAllDb, flushDbWrites } from "../db.js";
import { OpError } from "../errors.js";
import * as auth from "../ops/auth.js";
import type { OpContext } from "../ops/context.js";
import { readActiveListenerOwner } from "../listener-ipc.js";
import { APP_HOME, listProfiles } from "../store.js";
import { normalizeAccountInfo, refreshCacheForProfile } from "../zalo-directory.js";
import type { ServeConfig } from "./config.js";
import { HttpError, isSessionExpiredError, toHttpError } from "./errors.js";
import {
  HISTORY_PREVIEW_KIND,
  readPreviewItems,
  startHistoryPreview,
  touchPreview,
  type HistoryPreviewTimes,
} from "./history-preview.js";
import { JobStore, type Job } from "./jobs.js";
import { checkMediaUrl, checkMediaPath } from "./media-guard.js";
import { ProfileScheduler } from "./profile-queue.js";
import { findRoute, parseInput, ROUTES, type RouteDef } from "./routes.js";
import { isRawUpload, readBody, readRawUpload, type ParsedBody } from "./body.js";
import { SessionPool, type ApiFactory } from "./session-pool.js";
import { bearerToken, createTokenStore, type TokenEntry } from "./tokens.js";
import { WsCoordinator } from "./ws.js";

const PROFILE_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const JOB_ID_PATTERN = /^[0-9a-f-]{36}$/;
const QR_WAIT_MS = 20_000;
const REDACTED = "[redacted]";
const SECRET_KEYS = /^(cookie|cookies|imei|secretkey|zpw_enk|zpw_sek|password|token)$/i;

export type QrLogin = (profile: string, hooks: HeadlessQrLoginHooks, signal: AbortSignal) => Promise<API>;

export type ServeDeps = {
  /** Logs a profile in from its stored credentials (tests inject a fake). */
  apiFactory?: ApiFactory;
  qrLogin?: QrLogin;
  version: string;
  /** Access log and server notices; defaults to stderr. */
  log?: (line: string) => void;
  /** Shorter times for tests. */
  historyPreview?: Partial<HistoryPreviewTimes>;
};

export type ServeApp = {
  server: http.Server;
  pool: SessionPool;
  jobs: JobStore;
  scheduler: ProfileScheduler;
  /** Starts listening; resolves with "host:port" or the socket path. */
  listen(): Promise<string>;
  /** Stops accepting, waits for in-flight requests (bounded), cancels jobs, closes sessions and DBs. */
  close(): Promise<void>;
  readonly draining: boolean;
};

type RequestState = {
  token: TokenEntry | null;
  profile?: string;
};

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  const payload = JSON.stringify(body ?? null);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers,
  });
  res.end(payload);
}

function sendError(res: ServerResponse, error: HttpError): void {
  // server paths under OPENZCA_HOME stay on the server
  const message = error.message.split(APP_HOME).join("$OPENZCA_HOME");
  sendJson(res, error.status, { error: { code: error.wireCode, message } }, error.headers);
}

/** Removes secret values (by key, and any stored credential value wherever it appears). */
export function redactSecrets(value: unknown, secrets: string[]): unknown {
  const seen = new WeakSet<object>();
  const visit = (node: unknown): unknown => {
    if (typeof node === "string") {
      let out = node;
      for (const secret of secrets) {
        if (out.includes(secret)) out = out.split(secret).join(REDACTED);
      }
      return out;
    }
    if (!node || typeof node !== "object") return node;
    if (seen.has(node as object)) return null;
    seen.add(node as object);
    if (Array.isArray(node)) return node.map(visit);
    const source = typeof (node as { toJSON?: unknown }).toJSON === "function" ? (node as { toJSON(): unknown }).toJSON() : node;
    if (!source || typeof source !== "object") return visit(source);
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(source as Record<string, unknown>)) {
      out[key] = SECRET_KEYS.test(key) ? REDACTED : visit(child);
    }
    return out;
  };
  return visit(value);
}

function queryFields(url: URL): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const key of new Set(url.searchParams.keys())) {
    const all = url.searchParams.getAll(key);
    fields[key] = all.length === 1 ? all[0] : all;
  }
  return fields;
}

function withTimeoutResponse<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new HttpError("gateway_timeout", `The operation did not finish within ${ms} ms; it may still complete.`),
          ),
        ms,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

export function createServeApp(config: ServeConfig, deps: ServeDeps): ServeApp {
  const log = deps.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const tokens = createTokenStore(config.tokens);
  const authRequired = config.tokens.length > 0;
  const apiFactory: ApiFactory = deps.apiFactory ?? ((profile) => loginWithStoredCredentials(profile));
  const qrLogin: QrLogin = deps.qrLogin ?? ((profile, hooks, signal) => loginWithQrHeadless(profile, hooks, signal));
  const pool = new SessionPool(apiFactory);
  const jobs = new JobStore(config.jobTtlMs);
  const scheduler = new ProfileScheduler({
    writeIntervalMs: config.writeIntervalMs,
    queueMax: config.queueMax,
    readConcurrency: config.readConcurrency,
  });
  const coordinator = new WsCoordinator();
  const inFlight = new Set<Promise<void>>();
  let draining = false;

  function profileAllowed(profile: string, token: TokenEntry | null): boolean {
    if (config.profiles && !config.profiles.includes(profile)) return false;
    if (token?.profiles && !token.profiles.includes(profile)) return false;
    return true;
  }

  async function assertProfile(profile: string, token: TokenEntry | null): Promise<void> {
    if (!PROFILE_PATTERN.test(profile)) {
      throw new HttpError("bad_request", "Invalid profile name (use [A-Za-z0-9_-]).");
    }
    if (!profileAllowed(profile, token)) {
      throw new HttpError("forbidden", `Profile "${profile}" is not available to this token.`);
    }
    const db = await listProfiles();
    if (!db.profiles[profile]) {
      throw new HttpError("not_found", `Profile "${profile}" does not exist.`);
    }
  }

  /** Runs an op; a session that Zalo rejects is dropped and logged in again once. */
  async function runWithRelogin<T>(profile: string, task: () => Promise<T>): Promise<T> {
    try {
      return await task();
    } catch (error) {
      if (!isSessionExpiredError(error)) throw error;
      log(`serve: session of profile ${profile} rejected by Zalo; logging in again`);
      pool.invalidate(profile);
    }
    try {
      return await task();
    } catch (error) {
      if (isSessionExpiredError(error)) {
        pool.invalidate(profile);
        throw new HttpError("not_logged_in", `Zalo rejected the session of profile "${profile}". Run: auth login`);
      }
      throw error;
    }
  }

  function opContext(
    profile: string,
    body: ParsedBody | undefined,
    warnings: string[],
    progress?: (line: string) => void,
  ): OpContext & { ws: ReturnType<WsCoordinator["access"]> } {
    return {
      profile,
      getApi: () => pool.get(profile),
      warn: (message) => warnings.push(message),
      ws: coordinator.access(profile),
      progress,
      keepDbOpen: true,
      checkLocalPath: (input) => checkMediaPath(input, { mediaRoot: config.mediaRoot, uploadDir: body?.uploadDir }),
    };
  }

  async function checkUrls(input: Record<string, unknown>): Promise<void> {
    const candidates: string[] = [];
    if (Array.isArray(input.url)) {
      for (const entry of input.url as string[]) candidates.push(...entry.split(","));
    }
    if (typeof input.thumbnail === "string") candidates.push(input.thumbnail);
    for (const raw of candidates) {
      const value = raw.trim();
      if (/^https?:\/\//i.test(value)) await checkMediaUrl(value, config.allowPrivateUrls);
      else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value) && !/^file:\/\//i.test(value)) {
        throw new HttpError("bad_request", "Only http and https URLs are accepted.");
      }
    }
  }

  function mergeUploads(route: RouteDef, fields: Record<string, unknown>, body: ParsedBody): Record<string, unknown> {
    const uploads = route.uploads ?? [];
    const merged = { ...fields };
    for (const [name, paths] of Object.entries(body.files)) {
      const spec = uploads.find((entry) => entry.field === name);
      if (!spec) throw new HttpError("bad_request", `Unexpected file field "${name}".`);
      const [first, ...rest] = paths;
      if (merged[spec.field] !== undefined && first) {
        throw new HttpError("bad_request", `Give "${spec.field}" either as a file or as a field, not both.`);
      }
      merged[spec.field] = first;
      if (rest.length > 0) {
        if (!spec.extra) throw new HttpError("bad_request", `Only one "${spec.field}" file is accepted.`);
        const existing = merged[spec.extra];
        const list = Array.isArray(existing) ? existing : existing === undefined ? [] : [existing];
        merged[spec.extra] = [...list, ...rest];
      }
    }
    return merged;
  }

  async function respond(res: ServerResponse, profile: string, status: number, value: unknown, warnings: string[]) {
    const secrets = await pool.secrets(profile);
    const headers: Record<string, string> = {};
    if (warnings.length > 0) {
      headers["X-Openzca-Warnings"] = encodeURIComponent(JSON.stringify(redactSecrets(warnings, secrets)));
    }
    sendJson(res, status, redactSecrets(value, secrets), headers);
  }

  function jobError(error: unknown): { code: string; message: string } {
    const httpError = toHttpError(error);
    if (httpError.code === "internal") logInternal(error);
    return { code: httpError.wireCode, message: httpError.message };
  }

  function logInternal(error: unknown): void {
    const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    log(`serve: internal error: ${text.slice(0, 500)}`);
  }

  async function startLoginJob(profile: string): Promise<Job> {
    // a second POST while a login runs returns that login (and its current QR)
    const running = jobs.running("auth-login", profile);
    if (running) return running;
    const job = jobs.start(
      "auth-login",
      profile,
      async (current) => {
        const timer = setTimeout(
          () => current.controller.abort(new Error("QR login timed out")),
          config.loginTimeoutMs,
        );
        try {
          const api = await qrLogin(
            profile,
            {
              onQr: (image) => current.update({ status: "qr", qr: `data:image/png;base64,${image}` }),
              onScanned: (name) => current.update({ status: "scanned", scannedBy: name }),
              onExpired: () => current.log("QR expired; a new QR code was generated."),
            },
            current.controller.signal,
          );
          await pool.adopt(profile, api);
          const me = normalizeAccountInfo(await api.fetchAccountInfo());
          let cache: { friends: number; groups: number } | null = null;
          try {
            cache = await refreshCacheForProfile(profile, api);
          } catch (error) {
            current.log(`Login succeeded but cache refresh failed (${error instanceof Error ? error.message : String(error)}).`);
          }
          return { profile, loggedIn: true, userId: me.userId, displayName: me.displayName, cache };
        } catch (error) {
          if (current.controller.signal.aborted && !(error instanceof OpError)) {
            throw new OpError("conflict", "QR login cancelled or timed out.");
          }
          throw error;
        } finally {
          clearTimeout(timer);
        }
      },
      jobError,
    );
    // Give the caller the QR code in the first response when it comes quickly.
    const deadline = Date.now() + QR_WAIT_MS;
    while (!job.finished && !job.qr && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return job;
  }

  async function handleProfileRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    profile: string,
    rest: string,
    state: RequestState,
  ): Promise<void> {
    const method = req.method ?? "GET";

    // jobs
    if (rest === "/jobs") {
      if (method !== "GET") throw new HttpError("method_not_allowed", "Use GET.");
      return sendJson(res, 200, { jobs: jobs.list(profile).map((job) => job.view()) });
    }
    const jobMatch = /^\/jobs\/([^/]+)$/.exec(rest);
    if (jobMatch) {
      const id = jobMatch[1];
      const job = JOB_ID_PATTERN.test(id) ? jobs.get(id) : undefined;
      if (!job || job.profile !== profile) throw new HttpError("not_found", "Job not found.");
      if (method === "GET") {
        touchPreview(job);
        return respond(res, profile, 200, job.view(), []);
      }
      if (method === "DELETE") {
        if (job.kind === HISTORY_PREVIEW_KIND) {
          jobs.cancel(job);
          jobs.remove(job);
          return respond(res, profile, 202, job.view(), []);
        }
        if (job.kind !== "auth-login") {
          throw new HttpError("conflict", `A ${job.kind} job cannot be cancelled; it stops on its own.`);
        }
        jobs.cancel(job);
        return respond(res, profile, 202, job.view(), []);
      }
      throw new HttpError("method_not_allowed", "Use GET or DELETE.");
    }

    const itemsMatch = /^\/jobs\/([^/]+)\/items$/.exec(rest);
    if (itemsMatch) {
      if (method !== "GET") throw new HttpError("method_not_allowed", "Use GET.");
      const job = JOB_ID_PATTERN.test(itemsMatch[1]) ? jobs.get(itemsMatch[1]) : undefined;
      if (!job || job.profile !== profile) throw new HttpError("not_found", "Job not found.");
      return sendJson(res, 200, readPreviewItems(job, queryFields(url)));
    }

    // endpoints that are not plain ops
    if (rest === "/history/preview") {
      if (method !== "POST") throw new HttpError("method_not_allowed", "Use POST.");
      const body = await readBody(req, { bodyLimit: config.bodyLimit, uploadLimit: 0, allowMultipart: false });
      const job = await startHistoryPreview(jobs, profile, body.fields, { log, times: deps.historyPreview });
      return respond(res, profile, 202, job.view(), []);
    }
    if (rest === "/auth/login") {
      if (method !== "POST") throw new HttpError("method_not_allowed", "Use POST.");
      const body = await readBody(req, { bodyLimit: config.bodyLimit, uploadLimit: 0, allowMultipart: false });
      if (Object.keys(body.fields).length > 0) throw new HttpError("bad_request", "auth/login takes no fields.");
      const job = await startLoginJob(profile);
      return respond(res, profile, 202, job.view(), []);
    }
    if (rest === "/auth/logout") {
      if (method !== "POST") throw new HttpError("method_not_allowed", "Use POST.");
      const body = await readBody(req, { bodyLimit: config.bodyLimit, uploadLimit: 0, allowMultipart: false });
      if (Object.keys(body.fields).length > 0) throw new HttpError("bad_request", "auth/logout takes no fields.");
      const result = await scheduler.run(profile, "write", async () => {
        const out = await auth.authLogout(opContext(profile, undefined, []));
        pool.invalidate(profile);
        return out;
      });
      return sendJson(res, 200, result);
    }
    if (rest === "/account/label") {
      if (method !== "POST") throw new HttpError("method_not_allowed", "Use POST.");
      const body = await readBody(req, { bodyLimit: config.bodyLimit, uploadLimit: 0, allowMultipart: false });
      const label = body.fields.label;
      const unknown = Object.keys(body.fields).filter((key) => key !== "label");
      if (unknown.length > 0) throw new HttpError("bad_request", `Unknown field "${unknown[0]}".`);
      if (typeof label !== "string") throw new HttpError("bad_request", 'Field "label" is required.');
      return sendJson(res, 200, await auth.accountLabel({ name: profile, label }));
    }

    const route = findRoute(rest);
    if (!route) throw new HttpError("not_found", `No endpoint ${rest}.`);
    if (route.method !== method) throw new HttpError("method_not_allowed", `Use ${route.method}.`, { Allow: route.method });

    let body: ParsedBody | undefined;
    try {
      let fields: Record<string, unknown>;
      let fromQuery = method === "GET";
      if (method === "GET") {
        fields = queryFields(url);
      } else {
        if (route.uploads && isRawUpload(req)) {
          fromQuery = true;
          // raw upload: one file in the body, the other fields in the query string
          const raw = await readRawUpload(req, config.uploadLimit);
          body = raw.body;
          body.files[route.uploads[0].field] = [raw.path];
          fields = mergeUploads(route, queryFields(url), body);
        } else {
          if (url.search) throw new HttpError("bad_request", "Send POST fields in the body, not the query string.");
          body = await readBody(req, {
            bodyLimit: config.bodyLimit,
            uploadLimit: config.uploadLimit,
            allowMultipart: Boolean(route.uploads),
          });
          fields = mergeUploads(route, body.fields, body);
        }
      }
      const input = parseInput(route, fields, fromQuery);
      route.validate?.(input);
      await checkUrls(input);

      if (route.job) {
        const running = jobs.running(route.job, profile);
        if (running) {
          throw new HttpError(
            "conflict",
            `A ${route.job} job is already running for profile "${profile}" (job ${running.id}).`,
            { "X-Openzca-Job": running.id },
          );
        }
        const job = jobs.start(
          route.job,
          profile,
          async (current) => {
            const warnings: string[] = [];
            const ctx = opContext(profile, undefined, warnings, (line) => current.log(line));
            try {
              // jobs run outside the read/write lanes: a long sync must not hold up sends
              return await runWithRelogin(profile, () => route.run(ctx, input));
            } finally {
              for (const warning of warnings) current.log(`warning: ${warning}`);
              await ctx.ws.dispose();
            }
          },
          jobError,
        );
        return respond(res, profile, 202, job.view(), []);
      }

      const warnings: string[] = [];
      const ctx = opContext(profile, body, warnings);
      const task = async () => {
        try {
          return await runWithRelogin(profile, () => route.run(ctx, input));
        } finally {
          await ctx.ws.dispose();
        }
      };
      const work = route.lane === "local" ? task() : scheduler.run(profile, route.lane, task);
      // keep temp uploads until the op is really done, even after a timeout response
      let cleaned: Promise<void> = Promise.resolve();
      if (body) {
        const cleanup = body.cleanup;
        cleaned = work.then(cleanup, cleanup);
        body = undefined;
      }
      const result = await withTimeoutResponse(work, config.requestTimeoutMs);
      await cleaned;
      return respond(res, profile, 200, result, warnings);
    } finally {
      await body?.cleanup();
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse, state: RequestState): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = req.method ?? "GET";

    if (path === "/v1/health") {
      if (method !== "GET") throw new HttpError("method_not_allowed", "Use GET.");
      return sendJson(res, draining ? 503 : 200, { ok: !draining });
    }

    if (authRequired) {
      const presented = bearerToken(req.headers.authorization);
      const entry = presented ? tokens.verify(presented) : null;
      if (!entry) {
        req.resume();
        throw new HttpError("unauthorized", "Missing or invalid bearer token.", { "WWW-Authenticate": "Bearer" });
      }
      state.token = entry;
    }

    if (draining) {
      req.resume();
      throw new HttpError("unavailable", "Server is shutting down.", { Connection: "close" });
    }

    if (path === "/v1/version") {
      if (method !== "GET") throw new HttpError("method_not_allowed", "Use GET.");
      return sendJson(res, 200, { openzca: deps.version, api: 1 });
    }

    if (path === "/v1/profiles") {
      if (method === "GET") {
        const rows = (await auth.accountList()).filter((row) => profileAllowed(row.name, state.token));
        const withState = await Promise.all(
          rows.map(async (row) => {
            const owner = await readActiveListenerOwner(row.name).catch(() => null);
            return {
              ...row,
              session: pool.state(row.name),
              listener: owner && !owner.transient ? "running" : "none",
            };
          }),
        );
        return sendJson(res, 200, withState);
      }
      if (method === "POST") {
        const body = await readBody(req, { bodyLimit: config.bodyLimit, uploadLimit: 0, allowMultipart: false });
        const { name, label, ...unknown } = body.fields;
        if (Object.keys(unknown).length > 0) throw new HttpError("bad_request", `Unknown field "${Object.keys(unknown)[0]}".`);
        if (typeof name !== "string" || !PROFILE_PATTERN.test(name)) {
          throw new HttpError("bad_request", 'Field "name" must be a profile name ([A-Za-z0-9_-]).');
        }
        if (label !== undefined && typeof label !== "string") throw new HttpError("bad_request", 'Field "label" must be a string.');
        if (!profileAllowed(name, state.token)) {
          throw new HttpError("forbidden", `Profile "${name}" is not available to this token.`);
        }
        return sendJson(res, 201, await auth.accountAdd({ name, label }));
      }
      throw new HttpError("method_not_allowed", "Use GET or POST.");
    }

    const match = /^\/v1\/profiles\/([^/]+)(\/.+)$/.exec(path);
    if (!match) {
      req.resume();
      throw new HttpError("not_found", "Not found.");
    }
    let profile: string;
    try {
      profile = decodeURIComponent(match[1]);
    } catch {
      throw new HttpError("bad_request", "Invalid profile name.");
    }
    try {
      await assertProfile(profile, state.token);
    } catch (error) {
      req.resume();
      throw error;
    }
    state.profile = profile;
    return handleProfileRequest(req, res, url, profile, match[2], state);
  }

  const server = http.createServer({ requestTimeout: config.requestTimeoutMs + 10_000 }, (req, res) => {
    const startedAt = Date.now();
    const state: RequestState = { token: null };
    const work = (async () => {
      try {
        await handle(req, res, state);
      } catch (error) {
        const httpError = toHttpError(error);
        if (httpError.code === "internal") logInternal(error);
        sendError(res, httpError);
      } finally {
        const path = (req.url ?? "/").split("?")[0];
        log(
          `${new Date().toISOString()} ${req.method} ${path} ${res.statusCode} ${Date.now() - startedAt}ms` +
            (state.token ? ` token=${state.token.name}` : ""),
        );
      }
    })();
    inFlight.add(work);
    void work.finally(() => inFlight.delete(work));
  });
  server.headersTimeout = 30_000;
  server.keepAliveTimeout = 5_000;

  async function listen(): Promise<string> {
    if (config.socketPath) {
      const socketPath = config.socketPath;
      await removeStaleSocket(socketPath);
      const previousUmask = process.umask(0o177);
      try {
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(socketPath, () => {
            server.off("error", reject);
            resolve();
          });
        });
      } finally {
        process.umask(previousUmask);
      }
      await fs.chmod(socketPath, 0o600);
      return socketPath;
    }
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(config.port, config.host, () => {
        server.off("error", reject);
        resolve();
      });
    });
    const address = server.address() as net.AddressInfo;
    const host = address.family === "IPv6" ? `[${address.address}]` : address.address;
    return `${host}:${address.port}`;
  }

  let closing: Promise<void> | null = null;
  function close(): Promise<void> {
    closing ??= (async () => {
      draining = true;
      const stopped = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeIdleConnections();
      const deadline = new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, config.shutdownTimeoutMs);
        timer.unref();
      });
      await Promise.race([Promise.allSettled(Array.from(inFlight)), deadline]);
      await Promise.race([jobs.shutdown(), deadline]);
      await coordinator.releaseAll();
      server.closeAllConnections();
      await stopped;
      await flushDbWrites();
      await closeAllDb();
      if (config.socketPath) await fs.rm(config.socketPath, { force: true });
    })();
    return closing;
  }

  return {
    server,
    pool,
    jobs,
    scheduler,
    listen,
    close,
    get draining() {
      return draining;
    },
  };
}

async function removeStaleSocket(socketPath: string): Promise<void> {
  let stat;
  try {
    stat = await fs.lstat(socketPath);
  } catch {
    return;
  }
  if (!stat.isSocket()) {
    throw new Error(`${socketPath} exists and is not a socket.`);
  }
  const live = await new Promise<boolean>((resolve) => {
    const probe = net.createConnection(socketPath);
    probe.once("connect", () => {
      probe.destroy();
      resolve(true);
    });
    probe.once("error", () => resolve(false));
  });
  if (live) throw new Error(`Another server is listening on ${socketPath}.`);
  await fs.rm(socketPath, { force: true });
}

export const ROUTE_COUNT = ROUTES.length;
