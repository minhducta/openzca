// DB helpers used by commands: outgoing message persistence, reply quotes and time-range options.

import { ThreadType, type API, type SendMessageQuote } from "zca-js";
import {
  enqueueDbWrite,
  getMessageById,
  getThreadInfo,
  isDbEnabled,
  persistContact,
  persistMessage,
  persistThread,
  reconcileFriendRelationships,
  replaceThreadMembers,
  resolveScopeThreadId,
  type DbMedia,
  type DbThreadType,
} from "./db.js";
import { parseDurationInput, parseTimeBoundaryInput } from "./time-range.js";
import { prepareReplyMessage, prepareStoredReplyMessage } from "./reply.js";
import { listGroupMemberRows } from "./zalo-directory.js";
import { writeDebugLine } from "./debug-log.js";
import { normalizeCachedId, parsePositiveIntOption } from "./runtime.js";
import type { DebugScope } from "./debug-log.js";
import { OpError } from "./errors.js";

export function toDbThreadType(groupFlag?: boolean): DbThreadType {
  return groupFlag ? "group" : "user";
}

export function getDbWriteOverride(opts: { db?: boolean } | undefined): boolean | undefined {
  if (!opts || typeof opts.db !== "boolean") {
    return undefined;
  }
  return opts.db;
}

export async function shouldWriteToDb(profile: string, override?: boolean): Promise<boolean> {
  if (typeof override === "boolean") {
    return override;
  }
  return isDbEnabled(profile);
}

export async function resolveSendReplyQuote(params: {
  profile: string;
  api: API;
  threadId: string;
  threadType: ThreadType;
  replyId?: string;
  replyMessage?: string;
}): Promise<SendMessageQuote | undefined> {
  const replyId = params.replyId?.trim();
  const replyMessage = params.replyMessage?.trim();

  if (replyId && replyMessage) {
    throw new OpError("bad_request", "Use either --reply-id or --reply-message, not both.");
  }
  if (!replyId && !replyMessage) {
    return undefined;
  }

  if (replyId) {
    if (!(await shouldWriteToDb(params.profile))) {
      throw new OpError("conflict", "`--reply-id` requires the local DB. Enable DB/listen sync first.");
    }

    const row = await getMessageById({
      profile: params.profile,
      id: replyId,
    });
    if (!row) {
      throw new OpError("not_found", `Reply source not found in DB: ${replyId}`);
    }
    if ((row.threadType === "group") !== (params.threadType === ThreadType.Group)) {
      throw new OpError("bad_request", "Reply source thread type does not match --group.");
    }
    if (row.threadId !== params.threadId) {
      throw new OpError("bad_request", "Reply source belongs to a different thread.");
    }
    if (!row.rawMessage || typeof row.rawMessage !== "object") {
      if (!row.rawPayload || typeof row.rawPayload !== "object") {
        throw new OpError("bad_request", 
          "Reply source found in DB but has no reusable raw message payload. Re-sync or capture it via listener first.",
        );
      }
    }

    return prepareStoredReplyMessage(row, {
      threadId: params.threadId,
      threadType: params.threadType,
      selfId: params.api.getOwnId(),
    });
  }

  let parsedReplyMessage: unknown;
  try {
    parsedReplyMessage = JSON.parse(replyMessage as string);
  } catch (error) {
    throw new OpError("bad_request", 
      `Invalid JSON for --reply-message: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const preparedReply = prepareReplyMessage(parsedReplyMessage, {
    threadType: params.threadType,
    selfId: params.api.getOwnId(),
  });
  if (preparedReply.inferredThreadId && preparedReply.inferredThreadId !== params.threadId) {
    throw new OpError("bad_request", "Reply message belongs to a different thread.");
  }
  return preparedReply.quote;
}

export function scheduleDbWrite(
  profile: string,
  command: DebugScope | undefined,
  event: string,
  task: () => Promise<void>,
): void {
  enqueueDbWrite(profile, async () => {
    try {
      await task();
    } catch (error) {
      writeDebugLine(
        event,
        {
          profile,
          message: error instanceof Error ? error.message : String(error),
        },
        command,
      );
    }
  });
}

export function extractResponseMessageIds(value: unknown): string[] {
  const ids = new Set<string>();
  const visit = (item: unknown) => {
    if (!item) return;
    if (Array.isArray(item)) {
      for (const nested of item) {
        visit(nested);
      }
      return;
    }
    if (typeof item !== "object") {
      return;
    }
    const record = item as Record<string, unknown>;
    const msgId = normalizeCachedId(record.msgId);
    if (msgId) {
      ids.add(msgId);
    }
    for (const key of ["message", "attachment", "attachments", "results", "response"]) {
      if (key in record) {
        visit(record[key]);
      }
    }
  };
  visit(value);
  return Array.from(ids);
}

export async function persistOutgoingMessageBestEffort(params: {
  profile: string;
  api: API;
  threadId: string;
  group?: boolean;
  text?: string;
  msgType?: string;
  response: unknown;
  rawPayload?: unknown;
  media?: DbMedia[];
}): Promise<void> {
  const selfId = params.api.getOwnId();
  const threadType = toDbThreadType(params.group);
  const scopeThreadId = resolveScopeThreadId({
    threadType,
    rawThreadId: params.threadId,
    senderId: selfId,
    toId: params.threadId,
    selfId,
  });
  const messageIds = extractResponseMessageIds(params.response);
  const baseRecord = {
    profile: params.profile,
    scopeThreadId,
    rawThreadId: params.threadId,
    threadType,
    peerId: threadType === "user" ? scopeThreadId : undefined,
    senderId: selfId,
    senderName: undefined,
    toId: threadType === "user" ? params.threadId : undefined,
    timestampMs: Date.now(),
    msgType: params.msgType,
    contentText: params.text,
    media: params.media,
    source: "send",
    rawPayloadJson: params.rawPayload ? JSON.stringify(params.rawPayload) : undefined,
    rawMessageJson: JSON.stringify(params.response),
  };

  if (messageIds.length === 0) {
    await persistMessage(baseRecord);
    return;
  }

  for (const msgId of messageIds) {
    await persistMessage({
      ...baseRecord,
      msgId,
    });
  }
}

export async function persistGroupMembersSnapshot(
  profile: string,
  groupId: string,
  api: API,
  groupInfo?: Record<string, unknown>,
): Promise<void> {
  const rows = await listGroupMemberRows(api, groupId, groupInfo);
  const snapshotAtMs = Date.now();
  for (const row of rows) {
    await persistContact({
      profile,
      userId: row.userId,
      displayName: row.displayName,
      zaloName: row.zaloName,
      avatar: row.avatar,
      accountStatus: row.accountStatus,
      relationship: "seen_group",
      firstSeenAtMs: snapshotAtMs,
      lastSeenAtMs: snapshotAtMs,
      rawJson: row.rawJson,
    });
  }
  await replaceThreadMembers(
    profile,
    groupId,
    rows.map((row) => ({
      profile,
      scopeThreadId: groupId,
      userId: row.userId,
      displayName: row.displayName,
      zaloName: row.zaloName,
      avatar: row.avatar,
      accountStatus: row.accountStatus,
      rawJson: row.rawJson ?? JSON.stringify(row),
      snapshotAtMs,
    })),
  );
}

export async function persistFriendDirectory(profile: string, api: API): Promise<Map<string, string>> {
  const friends = await api.getAllFriends();
  const nameById = new Map<string, string>();

  for (const friend of friends) {
    const record = friend as Record<string, unknown>;
    const userId = normalizeCachedId(record.userId);
    if (!userId) continue;

    const displayName =
      typeof record.displayName === "string" && record.displayName.trim()
        ? record.displayName.trim()
        : undefined;
    const zaloName =
      typeof record.zaloName === "string" && record.zaloName.trim()
        ? record.zaloName.trim()
        : undefined;
    const avatar =
      typeof record.avatar === "string" && record.avatar.trim()
        ? record.avatar.trim()
        : undefined;
    const title = displayName || zaloName || userId;

    await persistContact({
      profile,
      userId,
      displayName,
      zaloName,
      avatar,
      accountStatus:
        typeof record.accountStatus === "number" && Number.isFinite(record.accountStatus)
          ? Math.trunc(record.accountStatus)
          : undefined,
      relationship: "friend",
      rawJson: JSON.stringify(friend),
    });

    await persistThread({
      profile,
      scopeThreadId: userId,
      rawThreadId: userId,
      threadType: "user",
      peerId: userId,
      title,
      rawJson: JSON.stringify(friend),
    });

    nameById.set(userId, title);
  }

  await reconcileFriendRelationships({
    profile,
    currentFriendIds: Array.from(nameById.keys()),
  });

  return nameById;
}

export function parseSinceDuration(label: string, value?: string): number | undefined {
  const parsed = parseDurationInput(value);
  if (parsed !== undefined) {
    return parsed;
  }
  if (!value || !value.trim()) {
    return undefined;
  }
  throw new OpError("bad_request", 
    `${label} must be a relative duration like 30s, 7m, 24h, 7d, or 2w.`,
  );
}

export function parseTimeBoundary(label: string, value?: string): number | undefined {
  const parsed = parseTimeBoundaryInput(value);
  if (parsed !== undefined) {
    return parsed;
  }
  if (!value || !value.trim()) {
    return undefined;
  }
  throw new OpError("bad_request", 
    `${label} must be an ISO timestamp, a date, or unix seconds/ms.`,
  );
}

export function pickExclusiveOption(
  primaryLabel: string,
  primaryValue: string | undefined,
  aliasLabel: string,
  aliasValue: string | undefined,
): string | undefined {
  if (primaryValue?.trim() && aliasValue?.trim()) {
    throw new OpError("bad_request", `Use either ${primaryLabel} or ${aliasLabel}, not both.`);
  }
  return primaryValue?.trim() ? primaryValue : aliasValue?.trim() ? aliasValue : undefined;
}

export function resolveMessageTimeRange(opts: {
  since?: string;
  from?: string;
  until?: string;
  to?: string;
}): { sinceMs?: number; untilMs?: number } {
  const sinceValue = opts.since?.trim() ? opts.since : undefined;
  const fromValue = opts.from?.trim() ? opts.from : undefined;
  const untilValue = pickExclusiveOption("--until", opts.until, "--to", opts.to);

  if (sinceValue && fromValue) {
    throw new OpError("bad_request", "Use either --since for a rolling window or --from/--to for an explicit range, not both.");
  }

  if (sinceValue && untilValue) {
    throw new OpError("bad_request", "Do not combine --since with --to/--until. Use --from/--to for explicit ranges.");
  }

  return {
    sinceMs: sinceValue
      ? parseSinceDuration("--since", sinceValue)
      : parseTimeBoundary("--from", fromValue),
    untilMs: parseTimeBoundary("--to/--until", untilValue),
  };
}

export function resolveMessageQueryOptions(opts: {
  since?: string;
  from?: string;
  until?: string;
  to?: string;
  limit?: string;
  all?: boolean;
  oldestFirst?: boolean;
}): { sinceMs?: number; untilMs?: number; limit?: number; newestFirst: boolean } {
  const { sinceMs, untilMs } = resolveMessageTimeRange(opts);
  if (opts.all && opts.limit?.trim()) {
    throw new OpError("bad_request", "Use either --all or --limit, not both.");
  }

  const explicitLimit = parsePositiveIntOption("--limit", opts.limit);
  const hasTimeFilter = sinceMs !== undefined || untilMs !== undefined;
  const limit = opts.all ? undefined : explicitLimit ?? (hasTimeFilter ? undefined : 20);
  const newestFirst = !Boolean(opts.oldestFirst);

  return {
    sinceMs,
    untilMs,
    limit,
    newestFirst,
  };
}

export async function resolveStoredChatThreadType(
  profile: string,
  chatId: string,
  forceGroup?: boolean,
): Promise<DbThreadType> {
  if (forceGroup) {
    return "group";
  }
  const row = await getThreadInfo({ profile, threadId: chatId });
  return row?.threadType === "group" ? "group" : "user";
}
