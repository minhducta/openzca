// Client side of the listen.sock protocol 2 (see listener-ipc.ts): lets another process (for example
// `zca serve`) use the WebSocket of a running `zca listen` instead of opening a second one.
import { EventEmitter } from "node:events";
import net from "node:net";
import { ThreadType } from "zca-js";
import {
  HISTORY_SYNC_ERRORS,
  HistorySyncError,
  type HistoryConversation,
  type HistorySyncErrorCode,
  type HistorySyncRequest,
  type HistorySyncState,
} from "./history-sync/sync.js";
import type { HistoryReference } from "./history-sync/reference.js";
import {
  getListenIpcSocketPath,
  type ListenerIpcCapability,
  type ListenerLike,
} from "./listener-ipc.js";

export type ListenerIpcInfo =
  | { available: false; reason: string }
  | { available: true; protocol: number; capabilities: string[]; pid?: number };

function newRequestId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 10)}`;
}

type OneShotResult =
  | { connected: false; reason: string }
  | { connected: true; response: Record<string, unknown> };

/** Sends one request line and resolves with the first response line. */
export async function sendListenerIpcRequest(
  profile: string,
  payload: Record<string, unknown>,
  options: { connectTimeoutMs?: number; timeoutMs?: number; socketPath?: string } = {},
): Promise<OneShotResult> {
  const socketPath = options.socketPath ?? getListenIpcSocketPath(profile);
  const connectTimeoutMs = options.connectTimeoutMs ?? 1_000;
  const timeoutMs = options.timeoutMs ?? 10_000;

  return await new Promise<OneShotResult>((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let connected = false;
    let settled = false;
    let buffer = "";

    const finish = (result?: OneShotResult, error?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      clearTimeout(requestTimer);
      if (!socket.destroyed) socket.destroy();
      if (error) reject(error);
      else resolve(result ?? { connected: false, reason: "unknown" });
    };

    const connectTimer = setTimeout(() => {
      finish(undefined, new Error(`Timed out waiting ${connectTimeoutMs}ms to connect listener IPC.`));
    }, connectTimeoutMs);
    const requestTimer = setTimeout(() => {
      finish(undefined, new Error(`Timed out waiting ${timeoutMs}ms for listener IPC response.`));
    }, timeoutMs);

    socket.setEncoding("utf8");
    socket.on("connect", () => {
      connected = true;
      clearTimeout(connectTimer);
      socket.write(`${JSON.stringify(payload)}\n`);
    });
    socket.on("data", (chunk) => {
      buffer += chunk;
      const newlineIndex = buffer.indexOf("\n");
      if (newlineIndex === -1) return;
      const line = buffer.slice(0, newlineIndex).trim();
      try {
        finish({ connected: true, response: JSON.parse(line) as Record<string, unknown> });
      } catch {
        finish(undefined, new Error("Listener IPC returned invalid JSON."));
      }
    });
    socket.on("error", (error) => {
      const code = (error as NodeJS.ErrnoException).code;
      if (!connected && (code === "ENOENT" || code === "ECONNREFUSED")) {
        finish({ connected: false, reason: code.toLowerCase() });
        return;
      }
      finish(undefined, error);
    });
    socket.on("close", () => {
      if (!connected) {
        finish({ connected: false, reason: "socket_closed_before_connect" });
        return;
      }
      finish(undefined, new Error("Listener IPC connection closed before response."));
    });
  });
}

/** Asks the running listener which requests it supports. Protocol 1 listeners only upload. */
export async function getListenerIpcInfo(
  profile: string,
  options: { socketPath?: string; timeoutMs?: number } = {},
): Promise<ListenerIpcInfo> {
  let result: OneShotResult;
  try {
    result = await sendListenerIpcRequest(
      profile,
      { kind: "hello", requestId: newRequestId(), profile },
      { timeoutMs: options.timeoutMs ?? 3_000, socketPath: options.socketPath },
    );
  } catch (error) {
    return { available: false, reason: error instanceof Error ? error.message : String(error) };
  }
  if (!result.connected) {
    return { available: false, reason: result.reason };
  }
  const response = result.response;
  if (response.kind === "hello_result" && response.ok === true) {
    return {
      available: true,
      protocol: Number(response.protocol) || 2,
      capabilities: Array.isArray(response.capabilities) ? response.capabilities.map(String) : [],
      pid: typeof response.pid === "number" ? response.pid : undefined,
    };
  }
  if (response.kind === "upload_result" && response.ok === false) {
    if (String(response.error ?? "").includes("Unsupported IPC request kind")) {
      return { available: true, protocol: 1, capabilities: ["upload"] };
    }
    return { available: false, reason: String(response.error ?? "hello failed") };
  }
  return { available: false, reason: "unexpected hello response" };
}

export function hasListenerCapability(info: ListenerIpcInfo, capability: ListenerIpcCapability): boolean {
  return info.available && info.capabilities.includes(capability);
}

/** api.uploadAttachment run by the listener process (its WebSocket receives file_done). */
export async function uploadAttachmentViaListenerIpc<T = unknown>(params: {
  profile: string;
  files: string[];
  threadId: string;
  threadType: ThreadType;
  socketPath?: string;
}): Promise<T> {
  const uploadTimeoutMs = Number.parseInt(process.env.OPENZCA_UPLOAD_TIMEOUT_MS ?? "", 10) || 120_000;
  const result = await sendListenerIpcRequest(
    params.profile,
    {
      kind: "upload_attachment",
      requestId: newRequestId(),
      profile: params.profile,
      threadId: params.threadId,
      threadType: params.threadType === ThreadType.Group ? "group" : "user",
      files: params.files,
      uploadTimeoutMs,
    },
    { timeoutMs: uploadTimeoutMs + 5_000, socketPath: params.socketPath },
  );
  if (!result.connected) {
    throw new Error(`Listener IPC unavailable (${result.reason}).`);
  }
  const response = result.response;
  if (response.ok !== true) {
    throw new Error(String(response.error ?? "Listener IPC attachment upload failed."));
  }
  return response.response as T;
}

/**
 * Stands in for `api.listener` in history crawls: start() opens an old_messages session on
 * listen.sock and emits "connected", requestOldMessages() asks the listener for a page, and pages
 * come back as "old_messages" events. stop() ends the session.
 */
export class IpcOldMessagesListener extends EventEmitter {
  private socket: net.Socket | null = null;
  private buffer = "";
  private readonly requestId = newRequestId();

  constructor(
    private readonly profile: string,
    private readonly socketPath: string = getListenIpcSocketPath(profile),
  ) {
    super();
  }

  start(): void {
    if (this.socket) throw new Error("Listener already started");
    const socket = net.createConnection(this.socketPath);
    this.socket = socket;
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      socket.write(`${JSON.stringify({ kind: "old_messages", requestId: this.requestId, profile: this.profile })}\n`);
    });
    socket.on("data", (chunk) => {
      this.buffer += chunk;
      let newlineIndex = this.buffer.indexOf("\n");
      while (newlineIndex !== -1) {
        const line = this.buffer.slice(0, newlineIndex).trim();
        this.buffer = this.buffer.slice(newlineIndex + 1);
        if (line) this.handleLine(line);
        newlineIndex = this.buffer.indexOf("\n");
      }
    });
    socket.on("error", (error) => {
      this.emit("error", error);
    });
    socket.on("close", () => {
      const wasOpen = this.socket === socket;
      this.socket = null;
      if (wasOpen) this.emit("closed", 1006, "listener IPC closed");
    });
  }

  private handleLine(line: string): void {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      this.emit("error", new Error("Listener IPC returned invalid JSON."));
      return;
    }
    switch (message.kind) {
      case "old_messages_ready":
        this.emit("connected");
        return;
      case "old_messages":
        this.emit(
          "old_messages",
          Array.isArray(message.messages) ? message.messages : [],
          message.threadType === "group" ? ThreadType.Group : ThreadType.User,
        );
        return;
      case "listener_closed":
        return;
      default:
        this.emit("error", new Error(String(message.error ?? "Listener IPC old_messages session failed.")));
    }
  }

  requestOldMessages(threadType: ThreadType, lastMsgId: string | null = null): void {
    if (!this.socket) throw new Error("Listener IPC session is not open.");
    this.socket.write(
      `${JSON.stringify({
        kind: "request_old_messages",
        threadType: threadType === ThreadType.Group ? "group" : "user",
        lastId: lastMsgId,
      })}\n`,
    );
  }

  stop(): void {
    const socket = this.socket;
    this.socket = null;
    if (socket && !socket.destroyed) socket.end();
  }

  asListener(): ListenerLike {
    return this as unknown as ListenerLike;
  }
}

export type HistorySyncHandlers = {
  /** The listener accepted the request. */
  onStarted(): void;
  onState(state: HistorySyncState): void;
  onConversations(conversations: HistoryConversation[]): void;
  onItems(items: HistoryReference[]): void;
};

/** How long a stopped sync may take to tell the phone before the connection is cut. */
const HISTORY_SYNC_STOP_MS = 5_000;

/**
 * Runs a history sync in the listener of the profile and resolves when it is complete. Aborting `signal` stops it.
 *
 * @throws {HistorySyncError} when it ends in any other way
 */
export async function runHistorySyncViaListenerIpc(
  profile: string,
  request: HistorySyncRequest,
  handlers: HistorySyncHandlers,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) throw new HistorySyncError("stopped");
  const socket = net.createConnection(getListenIpcSocketPath(profile));
  let stopTimer: NodeJS.Timeout | undefined;
  const onAbort = () => {
    if (socket.connecting) return void socket.destroy();
    socket.write(`${JSON.stringify({ kind: "stop" })}\n`);
    stopTimer = setTimeout(() => socket.destroy(), HISTORY_SYNC_STOP_MS);
  };
  signal.addEventListener("abort", onAbort);
  try {
    await new Promise<void>((resolve, reject) => {
      const fail = (code: HistorySyncErrorCode) => reject(new HistorySyncError(code));
      const handleLine = (line: string) => {
        const event = JSON.parse(line) as Record<string, any>;
        switch (event.kind) {
          case "history_sync_started":
            return handlers.onStarted();
          case "history_sync_state":
            return handlers.onState(event.state);
          case "history_sync_conversations":
            return handlers.onConversations(event.conversations);
          case "history_sync_items":
            return handlers.onItems(event.items);
          case "history_sync_end":
            if (event.error === null) return resolve();
            return fail(Object.hasOwn(HISTORY_SYNC_ERRORS, event.error) ? event.error : "listener_gone");
          default:
            return fail("listener_gone");
        }
      };
      let buffer = "";
      socket.setEncoding("utf8");
      socket.on("connect", () => {
        const { fromMs, hashKey, threadIds } = request;
        const line = { kind: "history_sync", requestId: newRequestId(), profile, fromMs, hashKey, threadIds };
        socket.write(`${JSON.stringify(line)}\n`);
      });
      socket.on("data", (chunk) => {
        const lines = (buffer + String(chunk)).split("\n");
        buffer = lines.pop()!;
        try {
          lines.filter(Boolean).forEach(handleLine);
        } catch {
          fail("listener_gone");
        }
      });
      // Its message is not passed on; "close" always follows.
      socket.on("error", () => undefined);
      socket.on("close", () => fail(signal.aborted ? "stopped" : "listener_gone"));
    });
  } finally {
    clearTimeout(stopTimer);
    signal.removeEventListener("abort", onAbort);
    socket.destroy();
  }
}
