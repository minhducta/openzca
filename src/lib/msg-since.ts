// `msg since`: every message (DMs and groups, the account's own included) from a point in time until
// now, read through the WebSocket's old_messages pages. Zalo serves those oldest first: no lastId gives
// the oldest page it still holds (about two weeks back), lastId gives the messages after that one, and
// only an empty page is the end (a page that is not full can have more after it). Each message is the
// payload `listen --raw` POSTs for it, so a webhook consumer can fill the gaps of a `listen` that was down.
import { ThreadType } from "zca-js";
import { parseRecentMessageTs, type RecentThreadMessage } from "./history.js";
import { parseMaxInboundMediaFiles, parseToggleDefaultTrue } from "./listen-inbound.js";
import {
  analyzeInboundMessage,
  buildListenMessagePayload,
  urlOnlyMediaEntries,
  type InboundMessageLike,
  type ListenMessagePayload,
} from "./listen-payload.js";
import type { ListenerLike } from "./listener-ipc.js";
import type { StickerImage } from "./sticker.js";

export type SinceStream = "user" | "group";
/** Only "empty" means the stream was read to its end. */
export type SinceStopReason = "empty" | "no_progress" | "max_pages" | "timeout" | "closed";

/** A read starts at the oldest message Zalo holds, not at sinceMs, so the default is the limit. */
export const SINCE_DEFAULT_MAX_PAGES = 200;
export const SINCE_MAX_PAGES_LIMIT = 200;
export const SINCE_DEFAULT_LOOKBACK_MS = 72 * 60 * 60 * 1000;
export const SINCE_IDLE_TIMEOUT_MS = 12_000;

export type SinceCrawlResult = {
  /** Messages with ts >= sinceMs, each once, in page order (DMs, then groups; oldest pages first). */
  messages: RecentThreadMessage[];
  /** Smallest ts seen, including messages older than sinceMs; null when no page had a message. */
  oldestTs: number | null;
  pages: Record<SinceStream, number>;
  stopReason: Record<SinceStream, SinceStopReason>;
};

const STREAMS: SinceStream[] = ["user", "group"];
const threadTypeOf = (stream: SinceStream) => (stream === "group" ? ThreadType.Group : ThreadType.User);

/**
 * Self-sent messages come with uidFrom "0" (and DMs to the account with idTo "0"). zca-js replaces
 * them with the account id when it builds the message; do the same here in case a page arrives raw.
 */
export function normalizeSinceMessage(message: RecentThreadMessage, selfId: string): RecentThreadMessage {
  const data = { ...(message.data as Record<string, unknown>) } as RecentThreadMessage["data"] & Record<string, unknown>;
  let threadId = message.threadId;
  const fromSelf = String(data.uidFrom ?? "") === "0";
  if (message.type !== ThreadType.Group) {
    if (!threadId) threadId = String(fromSelf ? data.idTo ?? "" : data.uidFrom ?? "");
    if (String(data.idTo ?? "") === "0") data.idTo = selfId;
  } else if (!threadId) {
    threadId = String(data.idTo ?? "");
  }
  if (fromSelf && selfId) data.uidFrom = selfId;
  const quote = data.quote as Record<string, unknown> | undefined;
  if (quote && typeof quote === "object" && quote.ownerId != null && typeof quote.ownerId !== "string") {
    data.quote = { ...quote, ownerId: String(quote.ownerId) };
  }
  return { threadId, type: message.type, data };
}

/**
 * The lastId that asks for the messages after this page: the msgId of its newest message (on equal
 * times, the last one in the page). "" when no message of the page has a msgId.
 */
function nextPageCursor(page: RecentThreadMessage[]): string {
  let cursor = "";
  let newestTs = Number.NEGATIVE_INFINITY;
  for (const entry of page) {
    const msgId = String(entry?.data?.msgId ?? "").trim();
    if (!msgId) continue;
    const ts = parseRecentMessageTs(entry.data.ts);
    if (ts < newestTs) continue;
    newestTs = ts;
    cursor = msgId;
  }
  return cursor;
}

/**
 * Reads the DM stream, then the group stream, from the oldest page forward, and keeps the messages
 * with ts >= `sinceMs`. A stream ends at an empty page (the only complete end), at a page that gives no
 * new cursor, after `maxPages` pages, when it is idle for `idleTimeoutMs`, or when the WebSocket
 * closes. Calls listener.start() once and listener.stop() once.
 */
export function crawlMessagesSince(
  listener: ListenerLike,
  options: { sinceMs: number; maxPages: number; idleTimeoutMs?: number; selfId?: string },
): Promise<SinceCrawlResult> {
  const idleTimeoutMs = options.idleTimeoutMs ?? SINCE_IDLE_TIMEOUT_MS;
  const selfId = options.selfId ?? "";
  return new Promise((resolve, reject) => {
    const collected: RecentThreadMessage[] = [];
    const seen = new Set<string>();
    const pages: Record<SinceStream, number> = { user: 0, group: 0 };
    const stopReason: Partial<Record<SinceStream, SinceStopReason>> = {};
    let oldestTs: number | null = null;
    let streamIndex = -1;
    let requestedCursors = new Set<string>();
    let connected = false;
    let settled = false;
    let idleTimer: NodeJS.Timeout | undefined;

    const current = (): SinceStream | undefined => STREAMS[streamIndex];

    const armIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => endStream("timeout"), idleTimeoutMs);
    };

    const cleanup = () => {
      if (idleTimer) clearTimeout(idleTimer);
      listener.off("connected", onConnected);
      listener.off("old_messages", onOldMessages);
      listener.off("error", onError);
      listener.off("closed", onClosed);
      try {
        listener.stop();
      } catch {
        // ignore
      }
    };

    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) {
        reject(error);
        return;
      }
      for (const stream of STREAMS) stopReason[stream] ??= "closed";
      resolve({ messages: collected, oldestTs, pages, stopReason: stopReason as SinceCrawlResult["stopReason"] });
    };

    const requestPage = (stream: SinceStream, cursor: string | null) => {
      if (cursor) requestedCursors.add(cursor);
      pages[stream] += 1;
      armIdleTimer();
      listener.requestOldMessages(threadTypeOf(stream), cursor);
    };

    const startNextStream = () => {
      streamIndex += 1;
      requestedCursors = new Set();
      const stream = current();
      if (!stream) {
        finish();
        return;
      }
      try {
        requestPage(stream, null);
      } catch {
        endStream("closed");
      }
    };

    function endStream(reason: SinceStopReason) {
      if (settled) return;
      const stream = current();
      if (!stream) return;
      stopReason[stream] = reason;
      if (reason === "closed") {
        // The WebSocket is gone: the remaining streams cannot be read either.
        finish();
        return;
      }
      startNextStream();
    }

    const onConnected = () => {
      if (connected || settled) return;
      connected = true;
      startNextStream();
    };

    const onOldMessages = (raw: unknown[], type: ThreadType) => {
      const stream = current();
      if (settled || !stream || type !== threadTypeOf(stream)) return;
      const page = (Array.isArray(raw) ? raw : []) as RecentThreadMessage[];
      if (page.length === 0) {
        endStream("empty");
        return;
      }

      for (const entry of page) {
        if (!entry || typeof entry !== "object" || !entry.data) continue;
        const message = normalizeSinceMessage(entry, selfId);
        const ts = parseRecentMessageTs(message.data.ts);
        if (ts <= 0) continue;
        if (oldestTs === null || ts < oldestTs) oldestTs = ts;
        if (ts < options.sinceMs) continue;
        const key = `${message.threadId}:${String(message.data.msgId ?? "")}:${String(message.data.cliMsgId ?? "")}`;
        if (seen.has(key)) continue;
        seen.add(key);
        collected.push(message);
      }

      if (pages[stream] >= options.maxPages) {
        endStream("max_pages");
        return;
      }
      const cursor = nextPageCursor(page);
      if (!cursor || requestedCursors.has(cursor)) {
        endStream("no_progress");
        return;
      }
      try {
        requestPage(stream, cursor);
      } catch {
        endStream("closed");
      }
    };

    const onError = (error: unknown) => {
      if (!connected) {
        finish(error);
        return;
      }
      endStream("closed");
    };

    const onClosed = () => {
      if (!connected) {
        finish(new Error("The Zalo WebSocket closed before history could be read."));
        return;
      }
      endStream("closed");
    };

    listener.on("connected", onConnected);
    listener.on("old_messages", onOldMessages);
    listener.on("error", onError);
    listener.on("closed", onClosed);

    // Until the WebSocket connects, the same idle timeout applies; the first page request replaces it.
    idleTimer = setTimeout(() => {
      stopReason.user = "timeout";
      stopReason.group = "timeout";
      finish();
    }, idleTimeoutMs);

    try {
      listener.start();
    } catch (error) {
      finish(error);
    }
  });
}

function isUndoEntry(message: RecentThreadMessage): boolean {
  const content = message.data?.content;
  return Boolean(content && typeof content === "object" && Object.prototype.hasOwnProperty.call(content, "deleteMsg"));
}

function compareOldestFirst(left: RecentThreadMessage, right: RecentThreadMessage): number {
  const tsDiff = parseRecentMessageTs(left.data?.ts) - parseRecentMessageTs(right.data?.ts);
  if (tsDiff !== 0) return tsDiff;
  const leftId = String(left.data?.msgId ?? "");
  const rightId = String(right.data?.msgId ?? "");
  if (leftId.length !== rightId.length) return leftId.length - rightId.length;
  return leftId.localeCompare(rightId);
}

/**
 * Turns crawled messages into `listen --raw` payloads, oldest first. Media is not downloaded: the
 * payload keeps the media URLs and has no mediaPath(s) / quoteMediaPath(s). Undo entries and messages
 * `listen` would not emit (no text, no media) are skipped.
 */
export async function buildSincePayloads(
  messages: RecentThreadMessage[],
  options: {
    resolveStickerUrl?: (id: number) => Promise<StickerImage | undefined>;
    maxMediaFiles?: number;
    downloadQuoteMedia?: boolean;
    includeReplyContext?: boolean;
  } = {},
): Promise<ListenMessagePayload[]> {
  const maxMediaFiles = options.maxMediaFiles ?? parseMaxInboundMediaFiles();
  const downloadQuoteMedia =
    options.downloadQuoteMedia ?? parseToggleDefaultTrue(process.env.OPENZCA_LISTEN_DOWNLOAD_QUOTE_MEDIA);
  const includeReplyContext =
    options.includeReplyContext ?? parseToggleDefaultTrue(process.env.OPENZCA_LISTEN_INCLUDE_QUOTE_CONTEXT);
  const payloads: ListenMessagePayload[] = [];
  for (const message of [...messages].sort(compareOldestFirst)) {
    if (isUndoEntry(message)) continue;
    const inbound = message as unknown as InboundMessageLike;
    const analysis = await analyzeInboundMessage(inbound, {
      maxMediaFiles,
      downloadQuoteMedia,
      resolveStickerUrl: options.resolveStickerUrl,
    });
    const built = buildListenMessagePayload(inbound, analysis, {
      mediaEntries: analysis.mediaKind ? urlOnlyMediaEntries(analysis.remoteMediaUrls) : [],
      quoteMediaEntries: urlOnlyMediaEntries(analysis.quoteRemoteMediaUrls),
      includeReplyContext,
    });
    if (built) payloads.push(built.payload);
  }
  return payloads;
}

/** True only when both streams were read to their end: nothing Zalo still holds is missing. */
export function isSinceComplete(stopReason: Record<SinceStream, SinceStopReason>): boolean {
  return STREAMS.every((stream) => stopReason[stream] === "empty");
}
