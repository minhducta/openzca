/**
 * Fetch the history from the phone: list the conversations with the one-time key, wait, then ask for the
 * messages. `syncMessages` of zca-js does this in one go, so its building blocks are used directly.
 */
import { setImmediate as yieldToEvents, setTimeout as sleep } from "node:timers/promises";
import { addItems, readPhoneMessage, type Hasher, type History, type RawItem, type SyncedConversation } from "./history.ts";
import {
  decodeConversationChunk,
  decodeMessageChunk,
  runSyncSession,
  SyncDeviceStatus,
  SyncTaskPriority,
  type ContextSession,
  type Listener,
  type ZProto,
} from "./zca.ts";

const UNLIMITED = 2147483647;
/** As Zalo Web and zca-js. */
const CONVERSATIONS_PER_REQUEST = 30;
const IDS_PER_REQUEST = 50;
const CMD_REQUEST_SYNC = 590;
const DEVICE_NAME = "Chrome - Windows";
const DOWNLOAD_LIMIT_MS = 180_000;

export const SYNC_ERRORS = [
  "refused",
  "no_answer",
  "phone_asleep",
  "not_confirmed",
  "stalled",
  "rejected",
  "cancelled",
  "phone_busy",
  "low_storage",
  "phone_logged_out",
  "download",
  "decode",
  "connection",
  "stopped",
] as const;
export type SyncError = (typeof SYNC_ERRORS)[number];
/** The phone never sent anything: what "V2 does not answer" means. */
export const SILENT_ERRORS: readonly SyncError[] = ["no_answer", "phone_asleep", "stalled"];
/** The user or the phone said no, or nobody is there to answer: asking again at once is pointless. */
const FINAL_ERRORS: readonly SyncError[] = [
  "refused",
  "not_confirmed",
  "rejected",
  "cancelled",
  "phone_logged_out",
  "connection",
  "stopped",
];

const DEVICE_ERRORS: Record<number, SyncError> = {
  [SyncDeviceStatus.UserReject]: "rejected",
  [SyncDeviceStatus.UserCancel]: "cancelled",
  [SyncDeviceStatus.Busy]: "phone_busy",
  [SyncDeviceStatus.LowStorage]: "low_storage",
  [SyncDeviceStatus.Logout]: "phone_logged_out",
};

export type SyncListener = Pick<Listener, "on" | "off" | "sendRequest">;

export type SyncSource = {
  uid: string;
  ctx: ContextSession;
  listener: SyncListener;
  zproto: ZProto;
  /** Without the time limit of the API calls: a piece can be large. */
  fetch: typeof fetch;
  /** Zalo's real ids for the ids of the sync protocol. */
  resolveIds(ids: string[]): Promise<Record<string, string>>;
};

export type StageReport = {
  error: SyncError | null;
  statuses: number[];
  /** Requests for which the phone asked its user. */
  prompts: number;
  requests: number;
  retried: number;
  ms: number;
};
export type SyncReport = {
  withKey: boolean;
  list: StageReport;
  /** null when the list already failed */
  messages: StageReport | null;
  /** Ids Zalo gave no answer for, and how many of the requests for them failed altogether. */
  unresolvedIds: number;
  failedIdRequests: number;
};

export type SyncProgress =
  | { phase: "listing" }
  | { phase: "waiting"; until: number; conversations: number }
  | { phase: "fetching"; done: number; total: number; messages: number }
  | { phase: "resolving" }
  | { phase: "prompt"; open: boolean };

export type SyncTimeouts = { confirmMs: number; batchMs: number };
/** `batchMs`: phones seem to pause the transfer while Zalo is in use, so 120 s and not the 30 s of zca-js. */
export const SYNC_TIMEOUTS: SyncTimeouts = { confirmMs: 120_000, batchMs: 120_000 };

export type SyncOptions = {
  source: SyncSource;
  from: number;
  tempKey: string | null;
  /** Pause between the list and the messages: does the phone ask again? */
  waitMs: number;
  hash: Hasher;
  signal: AbortSignal;
  onProgress?: (progress: SyncProgress) => void;
  timeouts?: SyncTimeouts;
};

class SyncFailure extends Error {
  code: SyncError;
  constructor(code: SyncError) {
    super(code);
    this.code = code;
  }
}

const newStage = (): StageReport => ({ error: null, statuses: [], prompts: 0, requests: 0, retried: 0, ms: 0 });

/** zca-js cannot be told to stop: play the event that the user cancelled on the phone. It then also tells the phone. */
function cancellable(listener: SyncListener, signal: AbortSignal) {
  const handlers = new Set<(event: { act: string; data: Record<string, unknown> }) => unknown>();
  let syncId: unknown;
  let stop = () => {};
  const stopped = new Promise<never>((_, reject) => (stop = () => reject(new SyncFailure("stopped"))));
  stopped.catch(() => {});
  const cancel = () => {
    stop();
    for (const handler of [...handlers]) {
      handler({ act: "transfer_status", data: { syncId, status: SyncDeviceStatus.UserCancel } });
    }
  };
  const wrapped = {
    on(name: "sync_event", handler: (event: { act: string; data: Record<string, unknown> }) => unknown) {
      handlers.add(handler);
      listener.on(name, handler);
    },
    off(name: "sync_event", handler: (event: { act: string; data: Record<string, unknown> }) => unknown) {
      handlers.delete(handler);
      listener.off(name, handler);
    },
    sendRequest(cmd: number, subCmd: number, data: Record<string, unknown>, timeout?: number) {
      const answer = listener.sendRequest(cmd, subCmd, data, timeout);
      if (cmd !== CMD_REQUEST_SYNC) return answer;
      syncId = data.syncId;
      return Promise.race([answer, stopped]);
    },
  };
  signal.addEventListener("abort", cancel);
  return { listener: wrapped as unknown as Listener, release: () => signal.removeEventListener("abort", cancel) };
}

const FAILED_STEPS = ["download failed", "decrypt failed", "decompress failed", "timeout", "refused"];

/** Which step zca-js was at says more than its error messages, which may also hold details. */
function classify(error: unknown, statuses: readonly number[], step: string, signal: AbortSignal): SyncError {
  if (signal.aborted) return "stopped";
  const last = statuses.at(-1);
  if (step === "download failed") return "download";
  if (step === "decrypt failed" || step === "decompress failed" || error instanceof EvalError) return "decode";
  if (last !== undefined && DEVICE_ERRORS[last]) return DEVICE_ERRORS[last];
  if (step === "timeout") {
    if (last === undefined) return "no_answer";
    if (last === SyncDeviceStatus.WaitingConfirm) return "not_confirmed";
    return last === SyncDeviceStatus.Idle ? "phone_asleep" : "stalled";
  }
  if (step === "refused") return "refused";
  return step === "request" ? "connection" : "decode";
}

const chunk = <T>(list: readonly T[], size: number) =>
  Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));

export async function syncHistory(options: SyncOptions): Promise<{ report: SyncReport; history: History | null }> {
  const { source, from, waitMs, hash, signal, onProgress = () => {}, timeouts = SYNC_TIMEOUTS } = options;
  const report: SyncReport = { withKey: options.tempKey !== null, list: newStage(), messages: null, unresolvedIds: 0, failedIdRequests: 0 };
  // One identity for the whole sync, one request number after the other, the key in the first request only.
  let tempKey = options.tempKey ?? undefined;
  let index = 0;
  const identity = source.zproto.generateKeyPair();
  const ctx = {
    ...source.ctx,
    options: {
      ...source.ctx.options,
      polyfill: ((url: string, init?: RequestInit) =>
        source.fetch(url, {
          ...init,
          signal: AbortSignal.any([signal, AbortSignal.timeout(DOWNLOAD_LIMIT_MS)]),
        })) as typeof fetch,
    },
  };

  type Query = { partition: string; from: number; to: number; limit: number };
  async function ask(stage: StageReport, type: "conversation" | "message", queries: Query[]) {
    if (signal.aborted) throw new SyncFailure("stopped");
    const statuses: number[] = [];
    let step = "";
    let prompted = false;
    const link = cancellable(source.listener, signal);
    stage.requests++;
    const key = tempKey;
    tempKey = undefined;
    try {
      return await runSyncSession(ctx, link.listener, source.zproto, identity, {
        type,
        priority: type === "conversation" ? SyncTaskPriority.High : SyncTaskPriority.Low,
        queries,
        index: index++,
        deviceName: DEVICE_NAME,
        confirmTimeout: timeouts.confirmMs,
        batchTimeout: timeouts.batchMs,
        tempKey: key,
        onDeviceStatus: (status) => {
          if (signal.aborted) return;
          statuses.push(status);
          const waiting = status === SyncDeviceStatus.WaitingConfirm;
          if (waiting && !prompted) stage.prompts++;
          prompted ||= waiting;
          onProgress({ phase: "prompt", open: waiting });
        },
        // Names of steps only: the details may hold more.
        debug: (name, details) => {
          if (["request failed", "dispose", "event of another sync ignored", "device status"].includes(name)) return;
          // The first failure counts: other pieces may still finish after it.
          if (FAILED_STEPS.includes(step)) return;
          step = name === "request ack" && details?.code !== 0 ? "refused" : name;
        },
      });
    } catch (error) {
      throw new SyncFailure(classify(error, statuses, step, signal));
    } finally {
      link.release();
      onProgress({ phase: "prompt", open: false });
      stage.statuses.push(...statuses);
    }
  }

  /** @returns null when the stage failed; the report says why */
  async function runStage<T>(stage: StageReport, work: () => Promise<T>): Promise<T | null> {
    const startedAt = Date.now();
    try {
      return await work();
    } catch (error) {
      stage.error = error instanceof SyncFailure ? error.code : signal.aborted ? "stopped" : "decode";
      return null;
    } finally {
      stage.ms = Date.now() - startedAt;
    }
  }

  // ---- the list ----
  onProgress({ phase: "listing" });
  const errors: History["errors"] = [];
  const listed = await runStage(report.list, async () => {
    const { chunks, errors: failed } = await ask(report.list, "conversation", [
      { partition: "", from, to: Number.MAX_SAFE_INTEGER, limit: UNLIMITED },
    ]);
    errors.push(...failed);
    return new Map(
      chunks
        .flatMap((data) => decodeConversationChunk(data).conversations)
        .map((c) => [`${c.convType === 2 ? "group" : "oneone"}/${c.convId}`, c]),
    );
  });
  if (!listed) return { report, history: null };
  const listedAt = Date.now();

  if (waitMs > 0) {
    onProgress({ phase: "waiting", until: Date.now() + waitMs, conversations: listed.size });
    await sleep(waitMs, undefined, { signal }).catch(() => {});
  }

  // ---- the messages ----
  const stage = newStage();
  report.messages = stage;
  const raw = new Map<string, RawItem[]>([...listed.keys()].map((partition) => [partition, []]));
  const fetched = await runStage(stage, async () => {
    const queries = [...listed].map(([partition, c]) => ({ partition, from, to: c.lastTs, limit: UNLIMITED }));
    let done = 0;
    let messages = 0;
    let failedInARow = 0;
    onProgress({ phase: "fetching", done, total: queries.length, messages });
    for (const group of chunk(queries, CONVERSATIONS_PER_REQUEST)) {
      const answer = await ask(stage, "message", group).catch(async (error: SyncFailure) => {
        if (FINAL_ERRORS.includes(error.code)) throw error;
        stage.retried++;
        return ask(stage, "message", group).catch((again: SyncFailure) => {
          // One lost request is a hole in the history; two in a row mean that nothing comes any more.
          if (FINAL_ERRORS.includes(again.code) || ++failedInARow > 1 || group.length === queries.length) throw again;
          errors.push(...group.map(({ partition }) => ({ partition, code: -1 })));
          return null;
        });
      });
      if (answer) {
        failedInARow = 0;
        errors.push(...answer.errors);
        // Decoding blocks: give the socket its turn after each piece, and let go of the text at once.
        while (answer.chunks.length > 0) {
          for (const partition of decodeMessageChunk(answer.chunks.pop()!).partitions) {
            const items = raw.get(partition.id);
            if (!items) continue;
            for (const message of partition.messages) items.push(readPhoneMessage(message, hash));
            messages += partition.messages.length;
          }
          await yieldToEvents();
          if (signal.aborted) throw new SyncFailure("stopped");
        }
      }
      done += group.length;
      onProgress({ phase: "fetching", done, total: queries.length, messages });
    }
    return true;
  });
  if (!fetched) return { report, history: null };

  // ---- the real ids ----
  onProgress({ phase: "resolving" });
  const wanted = new Set<string>();
  for (const [partition, items] of raw) {
    wanted.add(listed.get(partition)!.convId);
    for (const item of items) if (item.sender) wanted.add(item.sender);
  }
  const ids = new Map<string, string>();
  for (const group of chunk([...wanted], IDS_PER_REQUEST)) {
    if (signal.aborted) break;
    const answer = await source.resolveIds(group).catch(() => source.resolveIds(group)).catch(() => {
      report.failedIdRequests++;
      return {};
    });
    for (const [noised, id] of Object.entries(answer)) if (id && String(id) !== "0") ids.set(noised, String(id));
  }
  if (signal.aborted) {
    stage.error = "stopped";
    return { report, history: null };
  }
  report.unresolvedIds = wanted.size - ids.size;

  const conversations = new Map<string, SyncedConversation>();
  for (const [partition, items] of raw) {
    const conversation = listed.get(partition)!;
    const target: SyncedConversation = {
      partition,
      threadId: ids.get(conversation.convId) ?? null,
      chat: conversation.convType === 2 ? "group" : "direct",
      lastTs: conversation.lastTs,
      items: [],
    };
    addItems(
      target.items,
      items.map(({ sender, ...item }) => {
        const uid = ids.get(sender);
        return { ...item, senderMissing: !uid, direction: !uid ? "unknown" : uid === source.uid ? "out" : "in" };
      }),
    );
    raw.delete(partition);
    conversations.set(partition, target);
    await yieldToEvents();
  }
  return { report, history: { from, listedAt, conversations, errors } };
}
