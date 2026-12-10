// Listener ownership lock, the listen.sock IPC server/client and the upload listener (one WebSocket per profile).
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";

import { ThreadType, type API } from "zca-js";
import { ensureProfile, getProfileDir } from "./store.js";
import { writeDebugLine } from "./debug-log.js";
import {
  isListenerAlreadyStarted,
  parseBooleanFromEnv,
  parsePositiveIntFromEnv,
  parsePositiveIntFromUnknown,
  registerShutdownCallback,
  retrySendMethod,
  toErrorText,
  withTimeout,
} from "./runtime.js";
import type { DebugScope } from "./debug-log.js";

export type ListenerOwnerRecord = {
  pid: number;
  profile: string;
  sessionId?: string;
  startedAt: string;
};

export type ListenerOwnerLockHandle = {
  lockPath: string;
  release: () => Promise<void>;
};

export type ListenerIpcServerHandle = {
  socketPath: string;
  close: () => Promise<void>;
};

export type UploadIpcRequest = {
  kind: "upload";
  requestId: string;
  profile: string;
  threadId: string;
  threadType: "group" | "user";
  attachments: string[];
  uploadTimeoutMs?: number;
};

export type UploadIpcResponse =
  | {
      kind: "upload_result";
      requestId: string;
      ok: true;
      response: unknown;
    }
  | {
      kind: "upload_result";
      requestId: string;
      ok: false;
      error: string;
    };

export type UploadIpcAttemptResult =
  | { handled: true; response: unknown }
  | { handled: false; reason: string };

export function getListenerOwnerLockPath(profile: string): string {
  return path.join(getProfileDir(profile), "listener-owner.json");
}

export function getListenIpcSocketPath(profile: string): string {
  if (process.platform === "win32") {
    const safe = profile.replace(/[^A-Za-z0-9_-]/g, "_");
    return `\\\\.\\pipe\\openzca-listen-${safe}`;
  }
  return path.join(getProfileDir(profile), "listen.sock");
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM") return true;
    return false;
  }
}

export async function readListenerOwnerRecord(lockPath: string): Promise<ListenerOwnerRecord | null> {
  try {
    const raw = await fs.readFile(lockPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<ListenerOwnerRecord>;
    const pid = parsePositiveIntFromUnknown(parsed.pid);
    if (!pid) return null;
    return {
      pid,
      profile: String(parsed.profile ?? ""),
      sessionId: typeof parsed.sessionId === "string" ? parsed.sessionId : undefined,
      startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : "",
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    throw error;
  }
}

export async function readActiveListenerOwner(profile: string): Promise<ListenerOwnerRecord | null> {
  const lockPath = getListenerOwnerLockPath(profile);
  const record = await readListenerOwnerRecord(lockPath);
  if (!record) {
    await fs.rm(lockPath, { force: true });
    return null;
  }

  if (!isProcessAlive(record.pid)) {
    await fs.rm(lockPath, { force: true });
    return null;
  }

  return record;
}

export async function acquireListenerOwnerLock(
  profile: string,
  sessionId: string,
  command?: DebugScope,
): Promise<ListenerOwnerLockHandle> {
  await ensureProfile(profile);
  const lockPath = getListenerOwnerLockPath(profile);
  const record: ListenerOwnerRecord = {
    pid: process.pid,
    profile,
    sessionId,
    startedAt: new Date().toISOString(),
  };

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await fs.writeFile(lockPath, `${JSON.stringify(record, null, 2)}\n`, {
        encoding: "utf8",
        flag: "wx",
      });

      let released = false;
      return {
        lockPath,
        release: async () => {
          if (released) return;
          released = true;
          const current = await readListenerOwnerRecord(lockPath);
          if (current && current.pid !== process.pid) return;
          await fs.rm(lockPath, { force: true });
          writeDebugLine(
            "listen.owner.released",
            {
              profile,
              lockPath,
              pid: process.pid,
            },
            command,
          );
        },
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw error;

      const owner = await readActiveListenerOwner(profile);
      if (owner) {
        throw new Error(
          `Another openzca listener already owns profile "${profile}" (pid ${owner.pid}).`,
        );
      }
      await fs.rm(lockPath, { force: true });
    }
  }

  throw new Error(`Unable to acquire listener ownership for profile "${profile}".`);
}

export async function startListenerIpcServer(
  api: API,
  profile: string,
  sessionId: string,
  command?: DebugScope,
): Promise<ListenerIpcServerHandle | null> {
  if (!parseBooleanFromEnv("OPENZCA_LISTEN_IPC", true)) {
    writeDebugLine(
      "listen.ipc.disabled",
      {
        profile,
      },
      command,
    );
    return null;
  }

  const socketPath = getListenIpcSocketPath(profile);
  if (process.platform !== "win32") {
    await fs.rm(socketPath, { force: true });
  }

  const uploadTimeoutMs = parsePositiveIntFromEnv(
    "OPENZCA_UPLOAD_IPC_HANDLER_TIMEOUT_MS",
    parsePositiveIntFromEnv("OPENZCA_UPLOAD_TIMEOUT_MS", 120_000),
  );

  const server = net.createServer((socket) => {
    socket.setEncoding("utf8");
    let buffer = "";
    let done = false;

    const sendResponse = (response: UploadIpcResponse) => {
      if (done) return;
      done = true;
      socket.end(`${JSON.stringify(response)}\n`);
    };

    const fail = (requestId: string, message: string) => {
      sendResponse({
        kind: "upload_result",
        requestId,
        ok: false,
        error: message,
      });
    };

    const handleRequest = async (line: string) => {
      if (done) return;
      let parsed: UploadIpcRequest;
      try {
        parsed = JSON.parse(line) as UploadIpcRequest;
      } catch {
        fail("", "Invalid JSON request.");
        return;
      }

      if (parsed.kind !== "upload") {
        fail(parsed.requestId || "", "Unsupported IPC request kind.");
        return;
      }
      if (parsed.profile !== profile) {
        fail(parsed.requestId, "Profile mismatch.");
        return;
      }
      if (!parsed.threadId || !Array.isArray(parsed.attachments) || parsed.attachments.length === 0) {
        fail(parsed.requestId, "Invalid upload payload.");
        return;
      }

      const threadType = parsed.threadType === "group" ? ThreadType.Group : ThreadType.User;
      const requestTimeoutMs =
        parsePositiveIntFromUnknown(parsed.uploadTimeoutMs) ?? uploadTimeoutMs;
      const sendMessage = retrySendMethod(
        api.sendMessage.bind(api),
        command,
        (_payload, threadId, threadTypeArg) => ({
          kind: "listen.ipc.upload",
          threadId,
          threadType: threadTypeArg === ThreadType.Group ? "group" : "user",
        }),
      );

      writeDebugLine(
        "listen.ipc.upload.start",
        {
          profile,
          sessionId,
          requestId: parsed.requestId,
          threadId: parsed.threadId,
          threadType: parsed.threadType,
          attachmentCount: parsed.attachments.length,
          timeoutMs: requestTimeoutMs,
        },
        command,
      );

      try {
        const response = await withTimeout(
          sendMessage(
            {
              msg: "",
              attachments: parsed.attachments,
            },
            parsed.threadId,
            threadType,
          ),
          requestTimeoutMs,
          `Timed out waiting ${requestTimeoutMs}ms for IPC upload completion.`,
        );

        sendResponse({
          kind: "upload_result",
          requestId: parsed.requestId,
          ok: true,
          response,
        });

        writeDebugLine(
          "listen.ipc.upload.done",
          {
            profile,
            sessionId,
            requestId: parsed.requestId,
            threadId: parsed.threadId,
            threadType: parsed.threadType,
          },
          command,
        );
      } catch (error) {
        fail(parsed.requestId, toErrorText(error));
        writeDebugLine(
          "listen.ipc.upload.error",
          {
            profile,
            sessionId,
            requestId: parsed.requestId,
            threadId: parsed.threadId,
            threadType: parsed.threadType,
            message: toErrorText(error),
          },
          command,
        );
      }
    };

    socket.on("data", (chunk) => {
      if (done) return;
      buffer += chunk;
      if (buffer.length > 2_000_000) {
        fail("", "IPC request too large.");
        return;
      }

      const newlineIndex = buffer.indexOf("\n");
      if (newlineIndex === -1) return;

      const line = buffer.slice(0, newlineIndex).trim();
      buffer = "";
      if (!line) {
        fail("", "Empty IPC request.");
        return;
      }
      void handleRequest(line);
    });

    socket.on("error", (error) => {
      writeDebugLine(
        "listen.ipc.socket_error",
        {
          profile,
          sessionId,
          message: toErrorText(error),
        },
        command,
      );
    });
  });

  server.on("error", (error) => {
    writeDebugLine(
      "listen.ipc.server_error",
      {
        profile,
        sessionId,
        message: toErrorText(error),
      },
      command,
    );
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });

  writeDebugLine(
    "listen.ipc.started",
    {
      profile,
      sessionId,
      socketPath,
    },
    command,
  );

  let closed = false;
  return {
    socketPath,
    close: async () => {
      if (closed) return;
      closed = true;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      if (process.platform !== "win32") {
        await fs.rm(socketPath, { force: true });
      }
      writeDebugLine(
        "listen.ipc.stopped",
        {
          profile,
          sessionId,
          socketPath,
        },
        command,
      );
    },
  };
}

export async function tryUploadViaListenerIpc(
  profile: string,
  threadId: string,
  threadType: ThreadType,
  attachments: string[],
  command?: DebugScope,
): Promise<UploadIpcAttemptResult> {
  if (!parseBooleanFromEnv("OPENZCA_UPLOAD_IPC", true)) {
    return { handled: false, reason: "ipc_disabled" };
  }

  const socketPath = getListenIpcSocketPath(profile);
  const requestId = `${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 10)}`;
  const connectTimeoutMs = parsePositiveIntFromEnv("OPENZCA_UPLOAD_IPC_CONNECT_TIMEOUT_MS", 1_000);
  const requestTimeoutMs = parsePositiveIntFromEnv(
    "OPENZCA_UPLOAD_IPC_TIMEOUT_MS",
    parsePositiveIntFromEnv("OPENZCA_UPLOAD_TIMEOUT_MS", 120_000) + 5_000,
  );

  writeDebugLine(
    "msg.upload.ipc.try",
    {
      profile,
      threadId,
      threadType: threadType === ThreadType.Group ? "group" : "user",
      attachmentCount: attachments.length,
      socketPath,
      requestId,
      connectTimeoutMs,
      requestTimeoutMs,
    },
    command,
  );

  return await new Promise<UploadIpcAttemptResult>((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let connected = false;
    let settled = false;
    let responseBuffer = "";
    let requestSent = false;

    const finish = (result?: UploadIpcAttemptResult, error?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      clearTimeout(requestTimer);
      if (!socket.destroyed) {
        socket.destroy();
      }

      if (error) {
        reject(error);
        return;
      }
      resolve(result ?? { handled: false, reason: "unknown" });
    };

    const connectTimer = setTimeout(() => {
      finish(undefined, new Error(`Timed out waiting ${connectTimeoutMs}ms to connect upload IPC.`));
    }, connectTimeoutMs);

    const requestTimer = setTimeout(() => {
      finish(undefined, new Error(`Timed out waiting ${requestTimeoutMs}ms for upload IPC response.`));
    }, requestTimeoutMs);

    socket.setEncoding("utf8");

    socket.on("connect", () => {
      connected = true;
      clearTimeout(connectTimer);

      const payload: UploadIpcRequest = {
        kind: "upload",
        requestId,
        profile,
        threadId,
        threadType: threadType === ThreadType.Group ? "group" : "user",
        attachments,
      };
      socket.write(`${JSON.stringify(payload)}\n`);
      requestSent = true;
    });

    socket.on("data", (chunk) => {
      responseBuffer += chunk;
      const newlineIndex = responseBuffer.indexOf("\n");
      if (newlineIndex === -1) return;

      const line = responseBuffer.slice(0, newlineIndex).trim();
      if (!line) {
        finish(undefined, new Error("Upload IPC returned empty response."));
        return;
      }

      let parsed: UploadIpcResponse;
      try {
        parsed = JSON.parse(line) as UploadIpcResponse;
      } catch {
        finish(undefined, new Error("Upload IPC returned invalid JSON."));
        return;
      }

      if (parsed.kind !== "upload_result" || parsed.requestId !== requestId) {
        finish(undefined, new Error("Upload IPC returned mismatched response."));
        return;
      }

      if (!parsed.ok) {
        finish(undefined, new Error(parsed.error || "Upload IPC failed."));
        return;
      }

      finish({
        handled: true,
        response: parsed.response,
      });
    });

    socket.on("error", (error) => {
      const code = (error as NodeJS.ErrnoException).code;
      if (!connected && !requestSent && (code === "ENOENT" || code === "ECONNREFUSED")) {
        finish({
          handled: false,
          reason: code.toLowerCase(),
        });
        return;
      }
      finish(undefined, error);
    });

    socket.on("close", () => {
      if (settled) return;
      if (!connected && !requestSent) {
        finish({
          handled: false,
          reason: "socket_closed_before_connect",
        });
        return;
      }
      finish(undefined, new Error("Upload IPC connection closed before response."));
    });
  });
}

export async function stopUploadListenerSafely(
  api: API,
  command: DebugScope | undefined,
  waitClosedMs = 1_500,
): Promise<void> {
  await new Promise<void>((resolve) => {
    let settled = false;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (timeoutId) clearTimeout(timeoutId);
      api.listener.off("closed", onClosed);
      resolve();
    };

    const onClosed = () => {
      finish();
    };

    api.listener.on("closed", onClosed);
    timeoutId = setTimeout(finish, waitClosedMs);

    try {
      /**
       * zca-js Listener.stop() currently clears cipherKey immediately via reset(),
       * which can race with late websocket frames and trigger decode failures.
       * For upload flow, close the underlying ws directly and let zca-js reset on onclose.
       */
      const internalWs = (api.listener as unknown as { ws?: { close: (code?: number) => void } }).ws;
      if (internalWs && typeof internalWs.close === "function") {
        internalWs.close(1000);
        writeDebugLine("msg.upload.listener.stop.ws_close", undefined, command);
      } else {
        api.listener.stop();
        writeDebugLine("msg.upload.listener.stop", undefined, command);
      }
    } catch {
      finish();
    }
  });
}

export async function withUploadListener<T>(
  api: API,
  command: DebugScope | undefined,
  task: () => Promise<T>,
): Promise<T> {
  const connectTimeoutMs = parsePositiveIntFromEnv(
    "OPENZCA_UPLOAD_LISTENER_CONNECT_TIMEOUT_MS",
    8_000,
  );
  const uploadTimeoutMs = parsePositiveIntFromEnv(
    "OPENZCA_UPLOAD_TIMEOUT_MS",
    120_000,
  );

  let startedHere = false;
  const unregisterSignalCleanup = registerShutdownCallback(async () => {
    await stopUploadListenerSafely(api, command);
  });

  const sinkError = (error: unknown) => {
    writeDebugLine(
      "msg.upload.listener.error",
      {
        message: toErrorText(error),
      },
      command,
    );
  };
  const sinkClosed = (code: number, reason: string) => {
    writeDebugLine(
      "msg.upload.listener.closed",
      {
        code,
        reason: reason || undefined,
      },
      command,
    );
  };

  api.listener.on("error", sinkError);
  api.listener.on("closed", sinkClosed);

  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let timeoutId: ReturnType<typeof setTimeout> | undefined;

      const cleanup = () => {
        if (timeoutId) clearTimeout(timeoutId);
        api.listener.off("connected", onConnected);
        api.listener.off("error", onConnectError);
        api.listener.off("closed", onConnectClosed);
      };

      const finish = (error?: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) {
          reject(error);
          return;
        }
        resolve();
      };

      const onConnected = () => {
        writeDebugLine("msg.upload.listener.connected", undefined, command);
        finish();
      };

      const onConnectError = (error: unknown) => {
        finish(new Error(`Upload listener connection error: ${toErrorText(error)}`));
      };

      const onConnectClosed = (code: number, reason: string) => {
        finish(
          new Error(
            `Upload listener closed before ready (code=${code}${reason ? `, reason=${reason}` : ""}).`,
          ),
        );
      };

      timeoutId = setTimeout(() => {
        finish(new Error(`Timed out waiting ${connectTimeoutMs}ms for upload listener connection.`));
      }, connectTimeoutMs);

      api.listener.on("connected", onConnected);
      api.listener.on("error", onConnectError);
      api.listener.on("closed", onConnectClosed);

      try {
        api.listener.start();
        startedHere = true;
        writeDebugLine(
          "msg.upload.listener.start",
          {
            connectTimeoutMs,
            uploadTimeoutMs,
          },
          command,
        );
      } catch (error) {
        if (isListenerAlreadyStarted(error)) {
          writeDebugLine("msg.upload.listener.already_started", undefined, command);
          finish();
          return;
        }
        finish(error);
      }
    });

    return await withTimeout(
      task(),
      uploadTimeoutMs,
      `Timed out waiting ${uploadTimeoutMs}ms for file upload completion.`,
    );
  } finally {
    if (startedHere) {
      await stopUploadListenerSafely(api, command);
    }

    unregisterSignalCleanup();
    api.listener.off("error", sinkError);
    api.listener.off("closed", sinkClosed);
  }
}
