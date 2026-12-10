// How `zca serve` reaches a profile's Zalo WebSocket. Zalo allows one WebSocket per account session, so:
//   1. if a `zca listen` of the profile is running, go through its listen.sock (protocol 2);
//   2. otherwise take a short lease: a transient listener-owner lock plus the pooled API's own
//      listener, released as soon as the upload or history crawl ends. A `listen` that starts during a
//      lease waits for it (OPENZCA_LISTEN_OWNER_WAIT_MS).
// A protocol-1 listener (openzca <= 0.1.60) cannot serve these requests: the op fails with 409.
import crypto from "node:crypto";
import { ThreadType, type API } from "zca-js";
import type { DebugScope } from "../debug-log.js";
import { OpError } from "../errors.js";
import {
  acquireListenerOwnerLock,
  readActiveListenerOwner,
  stopUploadListenerSafely,
  tryUploadViaListenerIpc,
  withUploadListener,
  type ListenerLike,
  type ListenerOwnerLockHandle,
} from "../listener-ipc.js";
import {
  getListenerIpcInfo,
  hasListenerCapability,
  IpcOldMessagesListener,
  uploadAttachmentViaListenerIpc,
  type ListenerIpcInfo,
} from "../listener-ipc-client.js";
import type { UploadRouteKind, WsAccess } from "../ops/context.js";
import { Mutex } from "./profile-queue.js";

const LEASE_WAIT_MS = 10_000;

function oldListenerError(profile: string, what: string): OpError {
  return new OpError(
    "conflict",
    `A running \`zca listen\` owns the WebSocket of profile "${profile}" but cannot serve ${what} ` +
      "(its listen.sock is protocol 1 or unreachable). Restart it with this openzca version.",
  );
}

/** Per-profile WebSocket coordination shared by every request of the server. */
export class WsCoordinator {
  private readonly mutexes = new Map<string, Mutex>();
  private readonly active = new Set<() => Promise<void>>();

  mutex(profile: string): Mutex {
    let mutex = this.mutexes.get(profile);
    if (!mutex) {
      mutex = new Mutex();
      this.mutexes.set(profile, mutex);
    }
    return mutex;
  }

  track(release: () => Promise<void>): () => Promise<void> {
    this.active.add(release);
    return async () => {
      this.active.delete(release);
      await release();
    };
  }

  /** Releases every lease still held (shutdown). */
  async releaseAll(): Promise<void> {
    const releases = Array.from(this.active);
    this.active.clear();
    await Promise.allSettled(releases.map((release) => release()));
  }

  /** Access object for one request or job; dispose() frees what the op left held. */
  access(profile: string, scope?: DebugScope): WsAccess & { dispose(): Promise<void> } {
    return new RequestWsAccess(this, profile, scope);
  }
}

class RequestWsAccess implements WsAccess {
  private readonly held = new Set<() => Promise<void>>();
  private infoPromise?: Promise<ListenerIpcInfo>;

  constructor(
    private readonly coordinator: WsCoordinator,
    private readonly profile: string,
    private readonly scope?: DebugScope,
  ) {}

  private ipcInfo(): Promise<ListenerIpcInfo> {
    this.infoPromise ??= getListenerIpcInfo(this.profile);
    return this.infoPromise;
  }

  /** A live `listen` owner of another process (not a transient lease). */
  private async foreignListener(): Promise<boolean> {
    const owner = await readActiveListenerOwner(this.profile);
    return Boolean(owner && owner.pid !== process.pid && !owner.transient);
  }

  private async lease(): Promise<() => Promise<void>> {
    const unlockMutex = await this.coordinator.mutex(this.profile).acquire();
    let lock: ListenerOwnerLockHandle;
    try {
      lock = await acquireListenerOwnerLock(this.profile, `serve-${crypto.randomUUID()}`, this.scope, {
        transient: true,
        owner: "serve",
        waitForTransientMs: LEASE_WAIT_MS,
      });
    } catch (error) {
      unlockMutex();
      if (error instanceof Error && error.message.includes("already owns profile")) {
        throw oldListenerError(this.profile, "this request");
      }
      throw error;
    }
    let released = false;
    const release = this.coordinator.track(async () => {
      if (released) return;
      released = true;
      try {
        await lock.release();
      } finally {
        unlockMutex();
      }
    });
    this.held.add(release);
    return async () => {
      this.held.delete(release);
      await release();
    };
  }

  async historyListener(api: API): Promise<ListenerLike> {
    const info = await this.ipcInfo();
    if (hasListenerCapability(info, "old_messages")) {
      const ipc = new IpcOldMessagesListener(this.profile);
      this.held.add(async () => ipc.stop());
      return ipc.asListener();
    }
    if (info.available || (await this.foreignListener())) {
      throw oldListenerError(this.profile, "history requests");
    }

    const release = await this.lease();
    const listener = api.listener;
    let stopped = false;
    const wrapper: ListenerLike = {
      on: listener.on.bind(listener) as ListenerLike["on"],
      off: listener.off.bind(listener) as ListenerLike["off"],
      start: ((...args: Parameters<ListenerLike["start"]>) => listener.start(...args)) as ListenerLike["start"],
      requestOldMessages: ((...args: Parameters<ListenerLike["requestOldMessages"]>) =>
        listener.requestOldMessages(...args)) as ListenerLike["requestOldMessages"],
      stop: (() => {
        if (stopped) return;
        stopped = true;
        void stopUploadListenerSafely(api, this.scope).finally(() => release());
      }) as ListenerLike["stop"],
    };
    // If the op never stops the listener (it failed before start), dispose() releases the lease.
    this.held.add(async () => {
      if (!stopped) {
        stopped = true;
        await stopUploadListenerSafely(api, this.scope, 500).catch(() => undefined);
        await release();
      }
    });
    return wrapper;
  }

  async ensureUploadRoute(kind: UploadRouteKind): Promise<void> {
    const info = await this.ipcInfo();
    if (hasListenerCapability(info, "upload_attachment")) return;
    if (info.available || (await this.foreignListener())) {
      throw oldListenerError(this.profile, kind === "video" ? "video uploads" : "uploads");
    }
  }

  async withUploads<T>(api: API, task: (api: API) => Promise<T>): Promise<T> {
    const info = await this.ipcInfo();
    if (hasListenerCapability(info, "upload_attachment")) {
      return task(this.ipcApi(api));
    }
    if (info.available || (await this.foreignListener())) {
      throw oldListenerError(this.profile, "uploads");
    }
    const release = await this.lease();
    try {
      return await withUploadListener(api, this.scope, () => task(api));
    } finally {
      await release();
    }
  }

  /** The pooled API with uploads routed to the running listener. */
  private ipcApi(api: API): API {
    const profile = this.profile;
    const scope = this.scope;
    return new Proxy(api, {
      get(target, property, receiver) {
        if (property === "uploadAttachment") {
          return (files: string | string[], threadId: string, threadType: ThreadType = ThreadType.User) =>
            uploadAttachmentViaListenerIpc({
              profile,
              files: Array.isArray(files) ? files : [files],
              threadId,
              threadType,
            });
        }
        if (property === "sendMessage") {
          const original = Reflect.get(target, property, receiver) as API["sendMessage"];
          return async (message: Parameters<API["sendMessage"]>[0], threadId: string, threadType?: ThreadType) => {
            const payload = typeof message === "string" ? { msg: message } : message;
            const attachments = (payload as { attachments?: unknown }).attachments;
            const files = Array.isArray(attachments) ? attachments : attachments ? [attachments] : [];
            if (files.length === 0) return original.call(target, message, threadId, threadType);
            const extraKeys = Object.keys(payload).filter((key) => key !== "msg" && key !== "attachments");
            if (extraKeys.length > 0 || files.some((file) => typeof file !== "string")) {
              throw new OpError("conflict", "This attachment message cannot be sent through listen.sock.");
            }
            const result = await tryUploadViaListenerIpc(
              profile,
              threadId,
              threadType ?? ThreadType.User,
              files as string[],
              scope,
              { message: (payload as { msg?: string }).msg || undefined },
            );
            if (!result.handled) throw oldListenerError(profile, "uploads");
            return result.response as Awaited<ReturnType<API["sendMessage"]>>;
          };
        }
        return Reflect.get(target, property, receiver);
      },
    });
  }

  async dispose(): Promise<void> {
    const releases = Array.from(this.held);
    this.held.clear();
    await Promise.allSettled(releases.map((release) => release()));
  }
}
