// Reads references to old messages from the phone, over the WebSocket of the running listener: the phone lists its
// conversations, then sends the messages of the wanted ones. `syncMessages` of zca-js does this for every
// conversation in one go, so its building blocks are used directly.
import { setImmediate as yieldToEvents } from "node:timers/promises";
import type { Listener, SyncControlEvent } from "../../../vendor/zca-js/src/apis/listen.js";
import type { ContextSession } from "../../../vendor/zca-js/src/context.js";
import { decodeConversationChunk, decodeMessageChunk, SyncConversationType } from "../../../vendor/zca-js/src/sync/proto.js";
import {
  runSyncSession,
  SyncDeviceStatus,
  SyncTaskPriority,
  type SyncQuery,
} from "../../../vendor/zca-js/src/sync/session.js";
import type { ZProto } from "../../../vendor/zca-js/src/sync/zproto.js";
import { dedupe, isHttpsUrl, readMessage, type HistoryChat, type HistoryReference, type RawReference } from "./reference.js";

const DAY_MS = 24 * 60 * 60 * 1000;
export const MAX_DAYS = 90;
export const MAX_MESSAGES = 200_000;
export const MAX_THREADS = 2_000;

const UNLIMITED = 2147483647;
/** As Zalo Web and zca-js. */
const CONVERSATIONS_PER_REQUEST = 30;
const IDS_PER_REQUEST = 50;
const CMD_REQUEST_SYNC = 590;
const DEVICE_NAME = "Chrome - Windows";
const DOWNLOAD_LIMIT_MS = 180_000;
/** Code of the conversations of a request that failed twice, next to the phone's own codes. */
export const REQUEST_FAILED = -1;

/** Why a sync ended without its result. The texts are all a caller or a log ever gets to see. */
export const HISTORY_SYNC_ERRORS = {
  refused: "Zalo refused the sync request.",
  no_answer: "The phone did not answer. It may be offline.",
  phone_asleep: "Zalo is in the background on the phone and did not wake up.",
  not_confirmed: "The request was not confirmed on the phone in time.",
  rejected: "The request was refused on the phone.",
  phone_cancelled: "The sync was cancelled on the phone.",
  phone_busy: "The phone is syncing with another device.",
  low_storage: "The phone does not have enough free storage.",
  phone_logged_out: "The phone is logged out.",
  stalled: "The phone stopped sending data.",
  incomplete_list: "The phone could not send its whole list of conversations.",
  download: "The data from the phone could not be downloaded.",
  decoder: "Zalo's decoder could not be loaded.",
  decode: "The data from the phone could not be read.",
  id_lookup: "Zalo did not answer which conversations the phone listed.",
  too_many_messages: `The conversations hold more than ${MAX_MESSAGES} messages in this period.`,
  connection: "The listener lost its connection to Zalo.",
  listener_restart: "The listener had to restart.",
  listener_gone: "The listener ended.",
  busy: "The listener is already running a history sync.",
  abandoned: "Nobody asked about the job for too long.",
  stopped: "Stopped.",
} as const;
export type HistorySyncErrorCode = keyof typeof HISTORY_SYNC_ERRORS;

export class HistorySyncError extends Error {
  constructor(readonly code: HistorySyncErrorCode) {
    super(HISTORY_SYNC_ERRORS[code]);
    this.name = "HistorySyncError";
  }
}

/** Asking the phone again is pointless: somebody said no, nobody is there, or we are the ones who stop. */
const FINAL: ReadonlySet<HistorySyncErrorCode> = new Set<HistorySyncErrorCode>([
  "refused", "not_confirmed", "rejected", "phone_cancelled", "phone_logged_out",
  "connection", "listener_restart", "listener_gone", "stopped",
]);

const DEVICE_ERRORS: Partial<Record<SyncDeviceStatus, HistorySyncErrorCode>> = {
  [SyncDeviceStatus.UserReject]: "rejected",
  [SyncDeviceStatus.UserCancel]: "phone_cancelled",
  [SyncDeviceStatus.Busy]: "phone_busy",
  [SyncDeviceStatus.LowStorage]: "low_storage",
  [SyncDeviceStatus.Logout]: "phone_logged_out",
};

const DEVICE_NAMES = {
  [SyncDeviceStatus.Active]: "active",
  [SyncDeviceStatus.Idle]: "asleep",
  [SyncDeviceStatus.WaitingConfirm]: "waiting_confirm",
  [SyncDeviceStatus.Confirmed]: "confirmed",
  [SyncDeviceStatus.BypassConfirmed]: "confirmed",
  [SyncDeviceStatus.UserReject]: "rejected",
  [SyncDeviceStatus.UserCancel]: "cancelled",
  [SyncDeviceStatus.Busy]: "busy",
  [SyncDeviceStatus.LowStorage]: "low_storage",
  [SyncDeviceStatus.Logout]: "logged_out",
} as const satisfies Record<SyncDeviceStatus, string>;

export type HistorySyncRequest = { fromMs: number; hashKey: string; threadIds: string[] };

export type HistorySyncState = {
  phase: "starting" | "listing" | "fetching";
  /** What the phone said last. */
  device: (typeof DEVICE_NAMES)[SyncDeviceStatus] | null;
  decoderSha256: string | null;
  /** When the phone announced its list, before it was downloaded and read; Unix ms. */
  listedAt: number | null;
  /** Conversations in the phone's list, and how many of them Zalo gave no id for. */
  listed: number;
  unresolved: number;
  /** Messages read so far. */
  messages: number;
  /** Messages whose sender Zalo did not name: their direction is "unknown". */
  unknownSenders: number;
};

export type HistoryConversation = {
  threadId: string;
  chat: HistoryChat;
  /** References delivered; null while the conversation is still to come. */
  messages: number | null;
  /** One entry per piece that is missing: the phone's code, or REQUEST_FAILED. */
  errors: number[];
};

/** Everything a sync says. A sink may return a promise to slow the sync down. */
export type HistorySyncSink = {
  state(state: HistorySyncState): unknown;
  conversations(conversations: HistoryConversation[]): unknown;
  items(items: HistoryReference[]): unknown;
};

export type HistorySyncSource = {
  uid: string;
  ctx: ContextSession;
  listener: Pick<Listener, "on" | "off" | "sendRequest">;
  loadDecoder(): Promise<ZProto>;
  /** Zalo's ids for the ids of the sync protocol. */
  resolveIds(ids: string[]): Promise<Record<string, string>>;
};

export type HistorySyncOptions = HistorySyncRequest & {
  source: HistorySyncSource;
  /** Aborting with a `HistorySyncError` as reason sets the code the sync ends with. */
  signal: AbortSignal;
  sink: HistorySyncSink;
  timeouts?: { confirmMs: number; batchMs: number };
  maxMessages?: number;
};

/** batchMs: phones seem to pause the transfer while Zalo is in use, so not the 30 s of zca-js. */
const TIMEOUTS = { confirmMs: 120_000, batchMs: 120_000 };

/** @returns what is wrong with the request, or null */
export function checkHistorySyncRequest(request: Partial<Record<keyof HistorySyncRequest, unknown>>): string | null {
  const { fromMs, hashKey, threadIds } = request;
  const now = Date.now();
  if (!Number.isSafeInteger(fromMs) || (fromMs as number) >= now) return "fromMs must be a Unix time in ms in the past";
  // An hour of tolerance: the caller computed its 90 days a moment ago, on its own clock.
  if ((fromMs as number) < now - MAX_DAYS * DAY_MS - 3_600_000) return `fromMs must be at most ${MAX_DAYS} days ago`;
  if (typeof hashKey !== "string" || !/^[0-9a-f]{64}$/i.test(hashKey)) return "hashKey must be 32 bytes in hex";
  if (!Array.isArray(threadIds) || threadIds.length === 0) return "threadIds must be a non-empty array";
  if (threadIds.length > MAX_THREADS) return `threadIds must have at most ${MAX_THREADS} items`;
  if (!threadIds.every((id) => typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id))) {
    return "threadIds must contain ids as strings";
  }
  return null;
}

const reasonOf = (signal: AbortSignal) =>
  signal.reason instanceof HistorySyncError ? signal.reason : new HistorySyncError("stopped");

function throwIfStopped(signal: AbortSignal): void {
  if (signal.aborted) throw reasonOf(signal);
}

/**
 * zca-js cannot be told to stop. Its request ends, and it tells the phone, when the phone reports that the user
 * cancelled: a stop plays that event.
 */
function stoppable(listener: HistorySyncSource["listener"], signal: AbortSignal) {
  type Handler = (event: SyncControlEvent) => unknown;
  const handlers = new Set<Handler>();
  let syncId: unknown;
  let rejectAck = (_error: Error): void => undefined;
  const stopped = new Promise<never>((_, reject) => (rejectAck = reject));
  stopped.catch(() => undefined);
  const onAbort = () => {
    rejectAck(reasonOf(signal));
    for (const handler of [...handlers]) {
      handler({ act: "transfer_status", data: { syncId, status: SyncDeviceStatus.UserCancel } });
    }
  };
  signal.addEventListener("abort", onAbort);
  const wrapped = {
    on(name: "sync_event", handler: Handler) {
      handlers.add(handler);
      listener.on(name, handler);
    },
    off(name: "sync_event", handler: Handler) {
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
  return { listener: wrapped as unknown as Listener, release: () => signal.removeEventListener("abort", onAbort) };
}

const FAILED_STEPS = new Set(["download failed", "decrypt failed", "decompress failed", "timeout", "refused"]);
const NO_STEPS = new Set(["request failed", "dispose", "event of another sync ignored", "device status", "wake up sent"]);

/** From the step zca-js was at. Its error messages are not used: they may hold details. */
function classify(step: string, last: SyncDeviceStatus | undefined): HistorySyncErrorCode {
  if (step === "download failed") return "download";
  if (step === "decrypt failed" || step === "decompress failed") return "decode";
  const deviceError = last === undefined ? undefined : DEVICE_ERRORS[last];
  if (deviceError) return deviceError;
  if (step === "timeout") {
    if (last === undefined) return "no_answer";
    if (last === SyncDeviceStatus.WaitingConfirm) return "not_confirmed";
    return last === SyncDeviceStatus.Idle ? "phone_asleep" : "stalled";
  }
  if (step === "refused") return "refused";
  return step === "request" ? "connection" : "decode";
}

function chunksOf<T>(list: readonly T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));
}

type Wanted = { conversation: HistoryConversation; query: SyncQuery };

/** @throws {HistorySyncError} whenever the result would not be complete, save for the pieces listed in `errors` */
export async function syncHistory(options: HistorySyncOptions): Promise<void> {
  const { source, fromMs, signal, sink, timeouts = TIMEOUTS, maxMessages = MAX_MESSAGES } = options;
  const key = Buffer.from(options.hashKey, "hex");
  const threadIds = new Set(options.threadIds);
  const ids = new Map<string, string>();
  const state: HistorySyncState = {
    phase: "starting", device: null, decoderSha256: null, listedAt: null,
    listed: 0, unresolved: 0, messages: 0, unknownSenders: 0,
  };
  const report = (patch: Partial<HistorySyncState>) => sink.state({ ...Object.assign(state, patch) });

  throwIfStopped(signal);
  await report({});
  // One identity for the whole sync, and one request number after the other.
  let index = 0;
  const { zproto, identity } = await source
    .loadDecoder()
    .then((decoder) => ({ zproto: decoder, identity: decoder.generateKeyPair() }))
    .catch(() => {
      throw new HistorySyncError("decoder");
    });
  throwIfStopped(signal);
  const fetchPiece = (async (url: string, init?: RequestInit) => {
    if (!isHttpsUrl(url)) throw new Error("not an https address");
    // Without the time limit of the API calls: a piece can be large.
    return source.ctx.options.polyfill(url, {
      ...init,
      signal: AbortSignal.any([signal, AbortSignal.timeout(DOWNLOAD_LIMIT_MS)]),
    });
  }) as typeof fetch;
  const ctx: ContextSession = { ...source.ctx, options: { ...source.ctx.options, polyfill: fetchPiece } };

  async function ask(type: "conversation" | "message", queries: SyncQuery[]) {
    throwIfStopped(signal);
    let step = "";
    let last: SyncDeviceStatus | undefined;
    let firstPieceAt: number | null = null;
    const link = stoppable(source.listener, signal);
    try {
      const result = await runSyncSession(ctx, link.listener, zproto, identity, {
        type,
        priority: type === "conversation" ? SyncTaskPriority.High : SyncTaskPriority.Low,
        queries,
        index: index++,
        deviceName: DEVICE_NAME,
        confirmTimeout: timeouts.confirmMs,
        batchTimeout: timeouts.batchMs,
        onDeviceStatus: (status) => {
          if (signal.aborted) return;
          last = status;
          void report({ device: DEVICE_NAMES[status] ?? null });
        },
        // Only the names of the steps are used. The first failure counts: other pieces may still finish after it.
        debug: (name, details) => {
          if (name === "batch") firstPieceAt ??= Date.now();
          if (NO_STEPS.has(name) || FAILED_STEPS.has(step)) return;
          step = name === "request ack" && details?.code !== 0 ? "refused" : name;
        },
      });
      return { ...result, firstPieceAt: firstPieceAt ?? Date.now() };
    } catch {
      throwIfStopped(signal);
      throw new HistorySyncError(classify(step, last));
    } finally {
      link.release();
    }
  }

  /** @returns false when Zalo did not answer for some of them */
  async function resolve(wanted: Iterable<string>): Promise<boolean> {
    let complete = true;
    for (const group of chunksOf([...wanted].filter((id) => id && !ids.has(id)), IDS_PER_REQUEST)) {
      throwIfStopped(signal);
      const answer = await source
        .resolveIds(group)
        .catch(() => source.resolveIds(group))
        .catch(() => null);
      if (!answer) complete = false;
      for (const [noised, id] of Object.entries(answer ?? {})) {
        if (id && String(id) !== "0") ids.set(noised, String(id));
      }
    }
    throwIfStopped(signal);
    return complete;
  }

  async function listWanted(): Promise<Map<string, Wanted>> {
    const { chunks, errors, firstPieceAt: listedAt } = await ask("conversation", [
      { partition: "", from: fromMs, to: Number.MAX_SAFE_INTEGER, limit: UNLIMITED },
    ]);
    // Without the whole list, a conversation that is missing would look as if the phone did not have it.
    if (errors.length > 0) throw new HistorySyncError("incomplete_list");
    const listed = new Map(
      chunks
        .flatMap((data) => decodeConversationChunk(data).conversations)
        .map((c) => [`${c.convType === SyncConversationType.Group ? "group" : "oneone"}/${c.convId}`, c]),
    );
    if (!(await resolve([...listed.values()].map((c) => c.convId)))) throw new HistorySyncError("id_lookup");
    const wanted = new Map<string, Wanted>();
    let unresolved = 0;
    for (const [partition, c] of listed) {
      const threadId = ids.get(c.convId);
      if (!threadId) unresolved += 1;
      if (!threadId || !threadIds.has(threadId)) continue;
      const chat = c.convType === SyncConversationType.Group ? "group" : "direct";
      wanted.set(partition, {
        conversation: { threadId, chat, messages: null, errors: [] },
        query: { partition, from: fromMs, to: Number(c.lastTs), limit: UNLIMITED },
      });
    }
    ids.clear();
    await report({ listedAt, listed: listed.size, unresolved });
    return wanted;
  }

  async function readPieces(pieces: Uint8Array[], asked: ReadonlySet<string>): Promise<Map<string, RawReference[]>> {
    const read = new Map<string, RawReference[]>([...asked].map((partition) => [partition, []]));
    while (pieces.length > 0) {
      for (const partition of decodeMessageChunk(pieces.shift()!).partitions) {
        const items = read.get(partition.id);
        if (!items) continue;
        for (const message of partition.messages) items.push(readMessage(message, key));
        state.messages += partition.messages.length;
        if (state.messages > maxMessages) throw new HistorySyncError("too_many_messages");
      }
      await report({});
      // Decoding blocks: give the socket its turn after each piece.
      await yieldToEvents();
      throwIfStopped(signal);
    }
    return read;
  }

  async function deliver(wanted: Wanted, raw: RawReference[]): Promise<void> {
    const { threadId, chat } = wanted.conversation;
    const items = dedupe(raw);
    for (const page of chunksOf(items, 500)) {
      await sink.items(
        page.map(({ sender, ...item }) => {
          const uid = ids.get(sender);
          if (!uid) state.unknownSenders += 1;
          return { threadId, chat, ...item, direction: !uid ? "unknown" : uid === source.uid ? "out" : "in" };
        }),
      );
      await yieldToEvents();
      throwIfStopped(signal);
    }
    wanted.conversation.messages = items.length;
  }

  async function fetchMessages(all: Map<string, Wanted>): Promise<void> {
    const groups = chunksOf([...all.values()], CONVERSATIONS_PER_REQUEST);
    let failedInARow = 0;
    for (const group of groups) {
      const queries = group.map(({ query }) => query);
      let answer: Awaited<ReturnType<typeof ask>> | null = null;
      for (let attempt = 1; !answer && attempt <= 2; attempt += 1) {
        try {
          answer = await ask("message", queries);
        } catch (error) {
          if (FINAL.has((error as HistorySyncError).code)) throw error;
          // One lost request is a hole the caller is told about; two in a row mean that nothing comes any more.
          if (attempt === 2 && (++failedInARow > 1 || groups.length === 1)) throw error;
        }
      }
      if (answer) {
        failedInARow = 0;
        const asked = new Set(queries.map(({ partition }) => partition));
        for (const { partition, code } of answer.errors) {
          const hit = asked.has(partition) ? [all.get(partition)!] : group;
          for (const { conversation } of hit) conversation.errors.push(Number(code));
        }
        const read = await readPieces(answer.chunks, asked);
        await resolve(new Set([...read.values()].flatMap((items) => items.map(({ sender }) => sender))));
        for (const wanted of group) await deliver(wanted, read.get(wanted.query.partition)!);
      } else {
        for (const { conversation } of group) {
          conversation.messages = 0;
          conversation.errors.push(REQUEST_FAILED);
        }
      }
      await sink.conversations(group.map(({ conversation }) => conversation));
      await report({});
    }
  }

  try {
    await report({ phase: "listing", decoderSha256: zproto.info.sha256 });
    const wanted = await listWanted();
    await sink.conversations([...wanted.values()].map(({ conversation }) => conversation));
    await report({ phase: "fetching" });
    await fetchMessages(wanted);
  } catch (error) {
    throwIfStopped(signal);
    throw error instanceof HistorySyncError ? error : new HistorySyncError("decode");
  }
}
