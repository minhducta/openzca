// Recent message history: group history API and the WebSocket old_messages crawl.
import type { ListenerLike } from "./listener-ipc.js";
import path from "node:path";

import { ThreadType, type API } from "zca-js";
import { normalizeInboundListenRecord, type DbMention } from "./db.js";
import { normalizeCachedId, parsePositiveIntFromEnv, toEpochMs } from "./runtime.js";

export type RecentThreadMessageData = {
  actionId?: string;
  msgId: string;
  cliMsgId: string;
  uidFrom: string;
  dName?: string;
  ts: string;
  msgType: string;
  content: unknown;
};

export type RecentThreadMessage = {
  threadId: string;
  type: ThreadType;
  data: RecentThreadMessageData;
};

export type GroupHistoryCapableApi = API & {
  getGroupChatHistory?: (
    groupId: string,
    count?: number,
  ) => Promise<{ groupMsgs?: RecentThreadMessage[] }>;
};

export type GroupHistoryCustomApi = API & {
  __openzcaGroupHistory?: (props: {
    groupId: string;
    count: number;
  }) => Promise<{ groupMsgs?: unknown[] }>;
  custom?: <T, K = any>(
    name: string,
    callback: (args: { utils: any; props: K }) => T | Promise<T>,
  ) => void;
};

export function parseRecentMessageTs(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.trunc(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return 0;
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) {
      return Math.trunc(parsed);
    }
    const parsedDate = Date.parse(trimmed);
    if (Number.isFinite(parsedDate)) {
      return Math.trunc(parsedDate);
    }
  }
  return 0;
}

export function sortRecentMessagesNewestFirst(messages: RecentThreadMessage[]): RecentThreadMessage[] {
  return [...messages].sort((left, right) => {
    const rightTs = parseRecentMessageTs(right.data?.ts);
    const leftTs = parseRecentMessageTs(left.data?.ts);
    if (rightTs !== leftTs) return rightTs - leftTs;

    const rightMsgId = String(right.data?.msgId ?? "");
    const leftMsgId = String(left.data?.msgId ?? "");
    if (rightMsgId !== leftMsgId) return rightMsgId.localeCompare(leftMsgId);

    const rightCliMsgId = String(right.data?.cliMsgId ?? "");
    const leftCliMsgId = String(left.data?.cliMsgId ?? "");
    return rightCliMsgId.localeCompare(leftCliMsgId);
  });
}

export function getRecentMessageCursor(message: RecentThreadMessage | null): string {
  if (!message) return "";

  const msgId = String(message.data?.msgId ?? "").trim();
  if (msgId) return msgId;

  const actionId = String(message.data?.actionId ?? "").trim();
  if (actionId) return actionId;

  return String(message.data?.cliMsgId ?? "").trim();
}

export function getOldestRecentMessage(messages: RecentThreadMessage[]): RecentThreadMessage | null {
  let oldest: RecentThreadMessage | null = null;
  for (const message of messages) {
    if (!oldest) {
      oldest = message;
      continue;
    }
    if (parseRecentMessageTs(message.data?.ts) < parseRecentMessageTs(oldest.data?.ts)) {
      oldest = message;
    }
  }
  return oldest;
}

export function getRecentPageCursors(messages: RecentThreadMessage[]): string[] {
  const cursors: string[] = [];
  const seen = new Set<string>();

  const addCursor = (value: string) => {
    const cursor = value.trim();
    if (!cursor || seen.has(cursor)) return;
    seen.add(cursor);
    cursors.push(cursor);
  };

  addCursor(getRecentMessageCursor(getOldestRecentMessage(messages)));
  addCursor(getRecentMessageCursor(messages[messages.length - 1] ?? null));
  addCursor(getRecentMessageCursor(messages[0] ?? null));

  return cursors;
}

export type GroupHistoryCrawlResult = {
  messages: RecentThreadMessage[];
  stopReason: "limit" | "exhausted" | "max_pages" | "timeout" | "closed";
  pagesRequested: number;
};

export function normalizeGroupHistoryMessages(
  messages: unknown[],
  fallbackThreadId: string,
): RecentThreadMessage[] {
  const normalized: RecentThreadMessage[] = [];

  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    const raw = message as Record<string, unknown>;

    if (raw.data && raw.threadId) {
      const wrapped = raw as RecentThreadMessage;
      normalized.push(wrapped);
      continue;
    }

    const threadIdRaw = String(raw.idTo ?? "").trim();
    normalized.push({
      threadId: threadIdRaw || fallbackThreadId,
      type: ThreadType.Group,
      data: {
        actionId:
          typeof raw.actionId === "string" && raw.actionId.trim()
            ? raw.actionId
            : undefined,
        msgId: String(raw.msgId ?? ""),
        cliMsgId: String(raw.cliMsgId ?? ""),
        uidFrom: String(raw.uidFrom ?? ""),
        dName: typeof raw.dName === "string" ? raw.dName : undefined,
        ts: String(raw.ts ?? ""),
        msgType: String(raw.msgType ?? ""),
        content: raw.content ?? "",
      },
    });
  }

  return normalized;
}

export async function fetchRecentGroupMessagesViaCustomApi(
  api: API,
  threadId: string,
  count: number,
): Promise<RecentThreadMessage[]> {
  const customApi = api as GroupHistoryCustomApi;
  if (typeof customApi.__openzcaGroupHistory !== "function") {
    if (typeof customApi.custom !== "function") {
      throw new Error("Current zca-js build does not expose API custom hooks.");
    }

    customApi.custom("__openzcaGroupHistory", async ({ utils, props }) => {
      const serviceURL = utils.makeURL(`${api.zpwServiceMap.group[0]}/api/group/history`);
      const encryptedParams = utils.encodeAES(
        JSON.stringify({
          grid: props.groupId,
          count: props.count,
        }),
      );
      if (!encryptedParams) throw new Error("Failed to encrypt group history params.");
      const response = await utils.request(
        utils.makeURL(serviceURL, { params: encryptedParams }),
        { method: "GET" },
      );
      return await utils.resolve(response, (result: { data?: unknown }) => {
        if (typeof result.data === "string") {
          try {
            return JSON.parse(result.data) as { groupMsgs?: unknown[] };
          } catch {
            return { groupMsgs: [] as unknown[] };
          }
        }
        return (result.data ?? { groupMsgs: [] }) as { groupMsgs?: unknown[] };
      });
    });
  }

  const response = await customApi.__openzcaGroupHistory?.({
    groupId: threadId,
    count,
  });
  const messagesRaw = Array.isArray(response?.groupMsgs) ? response.groupMsgs : [];
  return sortRecentMessagesNewestFirst(
    normalizeGroupHistoryMessages(messagesRaw, threadId),
  ).slice(0, count);
}

export async function fetchRecentGroupMessagesViaApi(
  api: API,
  threadId: string,
  count: number,
  listener: ListenerLike = api.listener,
): Promise<RecentThreadMessage[]> {
  const historyApi = (api as GroupHistoryCapableApi).getGroupChatHistory;
  if (typeof historyApi === "function") {
    try {
      const response = await historyApi(threadId, count);
      const messagesRaw = Array.isArray(response?.groupMsgs) ? response.groupMsgs : [];
      return sortRecentMessagesNewestFirst(
        normalizeGroupHistoryMessages(messagesRaw, threadId),
      ).slice(0, count);
    } catch {
      // Fall back to websocket history path when direct group history API fails.
    }
  }
  try {
    return await fetchRecentGroupMessagesViaCustomApi(api, threadId, count);
  } catch {
    // Fall back to websocket history path when direct group history API fails.
  }
  return fetchRecentGroupMessagesViaListener(api, threadId, count, listener);
}

export async function fetchRecentGroupMessagesViaListener(
  api: API,
  threadId: string,
  count: number,
  listener: ListenerLike = api.listener,
): Promise<RecentThreadMessage[]> {
  const result = await crawlGroupHistoryViaListener(api, {
    threadId,
    limit: count,
    maxPages: parsePositiveIntFromEnv("OPENZCA_RECENT_GROUP_MAX_PAGES", 20),
    idleTimeoutMs: 12_000,
    listener,
  });
  return result.messages;
}

export async function crawlGroupHistoryViaListener(
  api: API,
  options: {
    threadId?: string;
    limit?: number;
    maxPages: number;
    idleTimeoutMs: number;
    /** WebSocket to use; defaults to api.listener. */
    listener?: ListenerLike;
    onMessages?: (messages: RecentThreadMessage[]) => Promise<void> | void;
    onPage?: (info: { pagesRequested: number; filteredCount: number; collectedCount: number }) => Promise<void> | void;
  },
): Promise<GroupHistoryCrawlResult> {
  const listener = options.listener ?? api.listener;
  return new Promise((resolve, reject) => {
    let settled = false;
    let stopReason: GroupHistoryCrawlResult["stopReason"] = "closed";
    const shouldCollect = options.limit != null || !options.onMessages;
    const collected: RecentThreadMessage[] = [];
    const seenMessageKeys = new Set<string>();
    const requestedCursors = new Set<string>();
    let pagesRequested = 0;
    let idleTimer: NodeJS.Timeout | undefined;
    let processing = Promise.resolve();

    const toKey = (message: RecentThreadMessage): string => {
      const msgId = String(message.data?.msgId ?? "");
      const cliMsgId = String(message.data?.cliMsgId ?? "");
      return `${message.threadId}:${msgId}:${cliMsgId}`;
    };

    const requestPage = (lastId: string | null) => {
      const cursor = String(lastId ?? "").trim();
      if (cursor) {
        if (requestedCursors.has(cursor)) return false;
        requestedCursors.add(cursor);
      }
      pagesRequested += 1;
      listener.requestOldMessages(ThreadType.Group, cursor || null);
      return true;
    };

    const armIdleTimer = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
      }
      idleTimer = setTimeout(() => {
        finish(undefined, "timeout");
      }, options.idleTimeoutMs);
    };

    const cleanup = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
      }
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

    const finish = (error?: unknown, reason?: GroupHistoryCrawlResult["stopReason"]) => {
      if (settled) return;
      settled = true;
      if (reason) {
        stopReason = reason;
      }
      void processing
        .then(() => {
          cleanup();
          if (error) {
            reject(error);
            return;
          }
          resolve({
            messages:
              options.limit != null
                ? sortRecentMessagesNewestFirst(collected).slice(0, options.limit)
                : collected,
            stopReason,
            pagesRequested,
          });
        })
        .catch((processingError) => {
          cleanup();
          reject(processingError);
        });
    };

    const onConnected = () => {
      try {
        armIdleTimer();
        requestPage(null);
      } catch (error) {
        finish(error, "closed");
      }
    };

    const onOldMessages = (messages: unknown[], type: ThreadType) => {
      if (type !== ThreadType.Group) return;
      armIdleTimer();
      const typedMessages = messages as RecentThreadMessage[];

      processing = processing
        .then(async () => {
          const filtered: RecentThreadMessage[] = [];

          for (const message of typedMessages) {
            if (options.threadId && message.threadId !== options.threadId) {
              continue;
            }
            const key = toKey(message);
            if (seenMessageKeys.has(key)) continue;
            seenMessageKeys.add(key);
            if (shouldCollect) {
              collected.push(message);
            }
            filtered.push(message);
          }

          if (filtered.length > 0) {
            await options.onMessages?.(filtered);
          }

          await options.onPage?.({
            pagesRequested,
            filteredCount: filtered.length,
            collectedCount: collected.length,
          });

          if (options.limit != null && collected.length >= options.limit) {
            finish(undefined, "limit");
            return;
          }

          if (typedMessages.length === 0) {
            finish(undefined, "exhausted");
            return;
          }

          if (pagesRequested >= options.maxPages) {
            finish(undefined, "max_pages");
            return;
          }

          const cursorCandidates = getRecentPageCursors(typedMessages);
          let requested = false;
          for (const cursor of cursorCandidates) {
            if (requestPage(cursor)) {
              requested = true;
              break;
            }
          }
          if (!requested) {
            finish(undefined, "exhausted");
          }
        })
        .catch((error) => {
          finish(error, "closed");
        });
    };

    const onError = (error: unknown) => {
      finish(error, "closed");
    };

    const onClosed = () => {
      finish(undefined, "closed");
    };

    listener.on("connected", onConnected);
    listener.on("old_messages", onOldMessages);
    listener.on("error", onError);
    listener.on("closed", onClosed);

    try {
      listener.start();
    } catch (error) {
      finish(error);
    }
  });
}

export async function fetchRecentUserMessagesViaListener(
  api: API,
  threadId: string,
  count: number,
  listener: ListenerLike = api.listener,
): Promise<RecentThreadMessage[]> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const collected: RecentThreadMessage[] = [];
    const seenMessageKeys = new Set<string>();
    const requestedCursors = new Set<string>();
    const maxPages = parsePositiveIntFromEnv("OPENZCA_RECENT_USER_MAX_PAGES", 20);
    let pagesRequested = 0;

    const toKey = (message: RecentThreadMessage): string => {
      const msgId = String(message.data?.msgId ?? "");
      const cliMsgId = String(message.data?.cliMsgId ?? "");
      return `${msgId}:${cliMsgId}`;
    };

    const requestPage = (lastId: string | null) => {
      const cursor = String(lastId ?? "").trim();
      if (cursor) {
        if (requestedCursors.has(cursor)) return false;
        requestedCursors.add(cursor);
      }
      pagesRequested += 1;
      listener.requestOldMessages(ThreadType.User, cursor || null);
      return true;
    };

    const cleanup = () => {
      clearTimeout(timeoutId);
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
      resolve(sortRecentMessagesNewestFirst(collected).slice(0, count));
    };

    const onConnected = () => {
      try {
        requestPage(null);
      } catch (error) {
        finish(error);
      }
    };

    const onOldMessages = (messages: unknown[], type: ThreadType) => {
      if (type !== ThreadType.User) return;

      const typedMessages = messages as RecentThreadMessage[];

      for (const message of typedMessages) {
        if (message.threadId === threadId) {
          const key = toKey(message);
          if (seenMessageKeys.has(key)) continue;
          seenMessageKeys.add(key);
          collected.push(message);
        }
      }

      if (collected.length >= count) {
        finish();
        return;
      }

      if (typedMessages.length === 0) {
        finish();
        return;
      }

      if (pagesRequested >= maxPages) {
        finish();
        return;
      }

      try {
        const cursorCandidates = getRecentPageCursors(typedMessages);
        let requested = false;
        for (const cursor of cursorCandidates) {
          if (requestPage(cursor)) {
            requested = true;
            break;
          }
        }
        if (!requested) finish();
      } catch (error) {
        finish(error);
      }
    };

    const onError = (error: unknown) => {
      finish(error);
    };

    const onClosed = () => {
      finish();
    };

    const timeoutId = setTimeout(() => {
      finish();
    }, 12_000);

    listener.on("connected", onConnected);
    listener.on("old_messages", onOldMessages);
    listener.on("error", onError);
    listener.on("closed", onClosed);

    try {
      listener.start();
    } catch (error) {
      finish(error);
    }
  });
}

export async function fetchRecentUserMessagesAcrossThreads(
  api: API,
  maxMessages: number,
  listener: ListenerLike = api.listener,
): Promise<RecentThreadMessage[]> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const collected: RecentThreadMessage[] = [];
    const seenMessageKeys = new Set<string>();
    const requestedCursors = new Set<string>();
    const maxPages = parsePositiveIntFromEnv("OPENZCA_RECENT_USER_MAX_PAGES", 20);
    let pagesRequested = 0;

    const toKey = (message: RecentThreadMessage): string => {
      const msgId = String(message.data?.msgId ?? "");
      const cliMsgId = String(message.data?.cliMsgId ?? "");
      return `${message.threadId}:${msgId}:${cliMsgId}`;
    };

    const requestPage = (lastId: string | null) => {
      const cursor = String(lastId ?? "").trim();
      if (cursor) {
        if (requestedCursors.has(cursor)) return false;
        requestedCursors.add(cursor);
      }
      pagesRequested += 1;
      listener.requestOldMessages(ThreadType.User, cursor || null);
      return true;
    };

    const cleanup = () => {
      clearTimeout(timeoutId);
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
      resolve(sortRecentMessagesNewestFirst(collected).slice(0, maxMessages));
    };

    const onConnected = () => {
      try {
        requestPage(null);
      } catch (error) {
        finish(error);
      }
    };

    const onOldMessages = (messages: unknown[], type: ThreadType) => {
      if (type !== ThreadType.User) return;
      const typedMessages = messages as RecentThreadMessage[];

      for (const message of typedMessages) {
        const key = toKey(message);
        if (seenMessageKeys.has(key)) continue;
        seenMessageKeys.add(key);
        collected.push(message);
      }

      if (collected.length >= maxMessages || typedMessages.length === 0 || pagesRequested >= maxPages) {
        finish();
        return;
      }

      try {
        const cursorCandidates = getRecentPageCursors(typedMessages);
        let requested = false;
        for (const cursor of cursorCandidates) {
          if (requestPage(cursor)) {
            requested = true;
            break;
          }
        }
        if (!requested) finish();
      } catch (error) {
        finish(error);
      }
    };

    const onError = (error: unknown) => {
      finish(error);
    };

    const onClosed = () => {
      finish();
    };

    const timeoutId = setTimeout(() => {
      finish();
    }, 12_000);

    listener.on("connected", onConnected);
    listener.on("old_messages", onOldMessages);
    listener.on("error", onError);
    listener.on("closed", onClosed);

    try {
      listener.start();
    } catch (error) {
      finish(error);
    }
  });
}

export function normalizeRecentMessageMentions(value: unknown): DbMention[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const rows: DbMention[] = [];
  const parseOptionalMentionInt = (input: unknown): number | undefined => {
    if (typeof input === "number" && Number.isFinite(input)) {
      return Math.trunc(input);
    }
    if (typeof input === "string" && input.trim()) {
      const parsed = Number(input.trim());
      if (Number.isFinite(parsed)) {
        return Math.trunc(parsed);
      }
    }
    return undefined;
  };
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const uid = normalizeCachedId(record.uid);
    if (!uid) continue;
    rows.push({
      uid,
      pos: parseOptionalMentionInt(record.pos),
      len: parseOptionalMentionInt(record.len),
      type:
        typeof record.type === "number" && Number.isFinite(record.type)
          ? Math.trunc(record.type)
          : typeof record.type === "string" && record.type.trim()
            ? Number.parseInt(record.type.trim(), 10)
            : undefined,
      rawJson: JSON.stringify(record),
    });
  }
  return rows;
}

export function toDbRecordFromRecentMessage(params: {
  profile: string;
  message: RecentThreadMessage;
  source: string;
  selfId?: string;
  title?: string;
}): ReturnType<typeof normalizeInboundListenRecord> {
  const content = params.message.data?.content;
  const quote = (params.message.data as {
    quote?: {
      globalMsgId?: string | number;
      cliMsgId?: string | number;
      ownerId?: string | number;
      msg?: string;
    };
  } | undefined)?.quote;
  return normalizeInboundListenRecord({
    profile: params.profile,
    threadType: params.message.type === ThreadType.Group ? "group" : "user",
    rawThreadId: params.message.threadId,
    senderId: params.message.data?.uidFrom,
    senderName: params.message.data?.dName,
    toId: (params.message.data as { idTo?: string } | undefined)?.idTo,
    selfId: params.selfId,
    title: params.title,
    msgId: params.message.data?.msgId,
    cliMsgId: params.message.data?.cliMsgId,
    actionId: params.message.data?.actionId,
    timestampMs: toEpochMs(params.message.data?.ts),
    msgType: params.message.data?.msgType,
    contentText: typeof content === "string" ? content : undefined,
    contentJson:
      content && typeof content === "object" ? JSON.stringify(content) : undefined,
    quoteMsgId: quote?.globalMsgId != null ? String(quote.globalMsgId) : undefined,
    quoteCliMsgId: quote?.cliMsgId != null ? String(quote.cliMsgId) : undefined,
    quoteOwnerId: quote?.ownerId != null ? String(quote.ownerId) : undefined,
    quoteText: typeof quote?.msg === "string" ? quote.msg : undefined,
    mentions: normalizeRecentMessageMentions(
      (params.message.data as { mentions?: unknown } | undefined)?.mentions,
    ),
    rawMessage: params.message.data,
    source: params.source,
  });
}
