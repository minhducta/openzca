// The history sync inside `zca listen`: one at a time, on the listener's own WebSocket. Its listen.sock session sends
// one JSON line per event, each with the requestId:
//   {"kind":"history_sync_started"}
//   {"kind":"history_sync_state","state":{…}}  {"kind":"history_sync_conversations","conversations":[…]}
//   {"kind":"history_sync_items","items":[…]}
//   {"kind":"history_sync_end","error":null | "<code>"}   (last line)
// Any line from the client, or the end of the connection, stops the sync.
import type net from "node:net";
import type { API } from "zca-js";
import type { ContextSession } from "../../../vendor/zca-js/src/context.js";
import { loadZProto } from "../../../vendor/zca-js/src/sync/zproto.js";
import {
  checkHistorySyncRequest,
  HistorySyncError,
  syncHistory,
  type HistorySyncErrorCode,
  type HistorySyncRequest,
  type HistorySyncSource,
} from "./sync.js";

function sourceOf(api: API): HistorySyncSource {
  const ctx = api.getContext() as ContextSession;
  return {
    uid: String(api.getOwnId()),
    ctx,
    listener: api.listener,
    loadDecoder: () => loadZProto(ctx),
    resolveIds: async (ids) => (await api.decryptGlobalID(ids)).data ?? {},
  };
}

export class HistorySyncHost {
  private current: { controller: AbortController; done: Promise<void> } | null = null;

  constructor(private readonly api: API) {}

  get running(): boolean {
    return this.current !== null;
  }

  /** Resolves when no sync runs, or after `ms`; tells which. */
  async waitIdle(ms: number): Promise<boolean> {
    if (!this.current) return true;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)));
    await Promise.race([this.current.done, timeout]);
    clearTimeout(timer);
    return !this.current;
  }

  /** Stops the running sync and tells the phone. Bounded: the process may be about to exit. */
  async stop(reason: HistorySyncErrorCode, waitMs = 1_000): Promise<void> {
    this.current?.controller.abort(new HistorySyncError(reason));
    await this.waitIdle(waitMs);
  }

  /** @returns stops this sync */
  open(socket: net.Socket, requestId: string, request: HistorySyncRequest): () => void {
    /** Resolves when the client can take more. Never rejects: a client that is gone stops the sync by `close`. */
    const send = async (kind: string, fields: Record<string, unknown> = {}): Promise<void> => {
      if (socket.destroyed || socket.writableEnded) return;
      if (socket.write(`${JSON.stringify({ kind: `history_sync_${kind}`, requestId, ...fields })}\n`)) return;
      await new Promise<void>((resolve) => {
        const ready = () => {
          socket.off("drain", ready);
          socket.off("close", ready);
          resolve();
        };
        socket.on("drain", ready);
        socket.on("close", ready);
      });
    };
    const end = (error: HistorySyncErrorCode | "bad_request" | null) => {
      void send("end", { error });
      socket.end();
    };
    if (checkHistorySyncRequest(request)) {
      end("bad_request");
      return () => undefined;
    }
    if (this.current) {
      end("busy");
      return () => undefined;
    }

    const controller = new AbortController();
    const run = { controller, done: this.run(request, controller, send, end) };
    this.current = run;
    void run.done.then(() => (this.current = null));
    return () => controller.abort(new HistorySyncError("stopped"));
  }

  private async run(
    request: HistorySyncRequest,
    controller: AbortController,
    send: (kind: string, fields?: Record<string, unknown>) => Promise<void>,
    end: (error: HistorySyncErrorCode | null) => void,
  ): Promise<void> {
    // The events of a sync are lost with the connection, even when the listener comes back by itself.
    const onDisconnect = () => controller.abort(new HistorySyncError("connection"));
    this.api.listener.on("disconnected", onDisconnect);
    this.api.listener.on("closed", onDisconnect);
    let error: HistorySyncErrorCode | null = null;
    let messages = 0;
    try {
      void send("started");
      await syncHistory({
        ...request,
        source: sourceOf(this.api),
        signal: controller.signal,
        sink: {
          state: (state) => {
            messages = state.messages;
            return send("state", { state });
          },
          conversations: (conversations) => send("conversations", { conversations }),
          items: (items) => send("items", { items }),
        },
      });
    } catch (caught) {
      error = caught instanceof HistorySyncError ? caught.code : "decode";
    } finally {
      this.api.listener.off("disconnected", onDisconnect);
      this.api.listener.off("closed", onDisconnect);
      end(error);
    }
    console.error(`History sync ended: ${error ?? "ok"}, ${messages} message(s) read`);
  }
}
