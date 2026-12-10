// Shared shape of command operations. An op does the work of one CLI command and returns the value the
// command prints (its `--json` value); the CLI renders it, the HTTP server returns it as JSON.
import type { API } from "zca-js";
import type { DebugScope } from "../debug-log.js";
import type { ListenerLike } from "../listener-ipc.js";

export { OpError, badRequest, notFound, type OpErrorCode } from "../errors.js";

export type UploadRouteKind = "video" | "upload";

/** How an op reaches the Zalo WebSocket (old_messages pages, upload completion). */
export type WsAccess = {
  /** A listener for one history crawl; the crawl calls start() once and stop() once. */
  historyListener(api: API): Promise<ListenerLike>;
  /**
   * Runs `task` while uploads can complete. The task must use the `api` it receives: in the server it
   * may route uploads to a running `zca listen` through listen.sock.
   */
  withUploads<T>(api: API, task: (api: API) => Promise<T>): Promise<T>;
  /** Throws when another process owns the profile's WebSocket and uploads cannot reach it. */
  ensureUploadRoute(kind: UploadRouteKind): Promise<void>;
};

export type OpContext = {
  profile: string;
  /** Logs in lazily; DB-only ops never call it. */
  getApi(): Promise<API>;
  scope?: DebugScope;
  /** Non-fatal warnings (the CLI prints them to stderr). */
  warn(message: string): void;
  ws: WsAccess;
  /** Progress lines of long operations (db sync). */
  progress?: (message: string) => void;
  /** Keep the profile's DB worker open after a sync (long-running server). */
  keepDbOpen?: boolean;
  /**
   * Checks a local file path given by the caller. The CLI accepts any path; the server only accepts
   * paths under its media root.
   */
  checkLocalPath(input: string): Promise<string>;
};
