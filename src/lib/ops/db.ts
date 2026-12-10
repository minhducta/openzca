// `db` commands: local SQLite status, queries and `db sync`.
import fs from "node:fs/promises";
import {
  closeDb,
  disableDb,
  enableDb,
  findContacts,
  findFriends,
  getContactInfo,
  getDbConfigPath,
  getDbStatus,
  getFriendInfo,
  getMessageById,
  getSelfProfile,
  getThreadInfo,
  listChats,
  listContacts,
  listFriends,
  listGroups,
  listMessages,
  listSyncState,
  listThreadMembers,
  readDbConfig,
  resolveDbPath,
} from "../db.js";
import { resolveMessageQueryOptions, resolveStoredChatThreadType } from "../db-helpers.js";
import { resolveSyncWindowCount, runDbSync, type DbSyncSummary } from "../db-sync.js";
import { notFound, type OpContext } from "./context.js";

export async function dbEnable(ctx: OpContext, input: { path?: string } = {}): Promise<unknown> {
  await enableDb(ctx.profile, input.path);
  return getDbStatus(ctx.profile);
}

export async function dbDisable(ctx: OpContext): Promise<unknown> {
  await disableDb(ctx.profile);
  await closeDb(ctx.profile);
  return getDbStatus(ctx.profile);
}

export async function dbReset(ctx: OpContext, input: { dropConfig?: boolean }): Promise<Record<string, unknown>> {
  const { profile } = ctx;
  const dbPath = await resolveDbPath(profile);
  const configPath = getDbConfigPath(profile);
  await closeDb(profile);

  const removedPaths: string[] = [];
  const deleteIfExists = async (filename: string) => {
    try {
      await fs.unlink(filename);
      removedPaths.push(filename);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
  };

  await deleteIfExists(dbPath);
  await deleteIfExists(`${dbPath}-wal`);
  await deleteIfExists(`${dbPath}-shm`);

  if (input.dropConfig) {
    await deleteIfExists(configPath);
  }

  const status = await getDbStatus(profile);
  return {
    profile,
    removedPaths,
    droppedConfig: Boolean(input.dropConfig),
    status: {
      enabled: status.enabled,
      path: status.path,
      exists: status.exists,
      messageCount: status.messageCount,
      threadCount: status.threadCount,
      groupCount: status.groupCount,
      userCount: status.userCount,
    },
  };
}

export async function dbStatus(ctx: OpContext): Promise<Record<string, unknown>> {
  const { profile } = ctx;
  const config = await readDbConfig(profile);
  const status = await getDbStatus(profile);
  const syncRows = await listSyncState({ profile });
  return {
    profile,
    enabled: status.enabled,
    path: await resolveDbPath(profile),
    exists: status.exists,
    configuredPath: config.path ?? null,
    messageCount: status.messageCount,
    threadCount: status.threadCount,
    groupCount: status.groupCount,
    userCount: status.userCount,
    syncStates: {
      total: syncRows.length,
      synced: syncRows.filter((row) => row.status === "synced").length,
      errors: syncRows.filter((row) => row.status === "error").length,
    },
    lastMessageAtMs: status.lastMessageAtMs ?? null,
    updatedAt: status.updatedAt ?? null,
  };
}

const NO_SELF_PROFILE = "No stored self profile in DB. Run `openzca db sync` first.";

export async function dbMeInfo(ctx: OpContext): Promise<unknown> {
  const row = await getSelfProfile(ctx.profile);
  if (!row?.info) {
    throw notFound(NO_SELF_PROFILE);
  }
  return row.info;
}

export async function dbMeId(ctx: OpContext): Promise<{ userId: string }> {
  const row = await getSelfProfile(ctx.profile);
  if (!row?.userId) {
    throw notFound(NO_SELF_PROFILE);
  }
  return { userId: row.userId };
}

export async function dbGroupList(ctx: OpContext): Promise<unknown> {
  return listGroups(ctx.profile);
}

export async function dbGroupInfo(ctx: OpContext, input: { groupId: string }): Promise<unknown> {
  const row = await getThreadInfo({ profile: ctx.profile, threadId: input.groupId, threadType: "group" });
  if (!row) {
    throw notFound(`Group not found in DB: ${input.groupId}`);
  }
  return row;
}

export async function dbGroupMembers(ctx: OpContext, input: { groupId: string }): Promise<unknown> {
  return listThreadMembers({ profile: ctx.profile, threadId: input.groupId });
}

export type MessageQueryInput = {
  since?: string;
  from?: string;
  until?: string;
  to?: string;
  limit?: string;
  all?: boolean;
  oldestFirst?: boolean;
};

export async function dbGroupMessages(
  ctx: OpContext,
  input: MessageQueryInput & { groupId: string },
): Promise<{ groupId: string; count: number; messages: unknown[] }> {
  const { sinceMs, untilMs, limit, newestFirst } = resolveMessageQueryOptions(input);
  const rows = await listMessages({
    profile: ctx.profile,
    threadId: input.groupId,
    threadType: "group",
    sinceMs,
    untilMs,
    limit,
    newestFirst,
  });
  return {
    groupId: input.groupId,
    count: rows.length,
    messages: rows,
  };
}

/** `db contact …` (all contacts) and `db friend …` (relationship "friend"). */
export type ContactScope = { relationship?: "friend" };

export async function dbContactList(ctx: OpContext, scope: ContactScope): Promise<unknown> {
  return scope.relationship === "friend" ? listFriends(ctx.profile) : listContacts({ profile: ctx.profile });
}

export async function dbContactFind(ctx: OpContext, scope: ContactScope, input: { query: string }): Promise<unknown> {
  return scope.relationship === "friend"
    ? findFriends({ profile: ctx.profile, query: input.query })
    : findContacts({ profile: ctx.profile, query: input.query });
}

export async function dbContactInfo(ctx: OpContext, scope: ContactScope, input: { userId: string }): Promise<unknown> {
  const row =
    scope.relationship === "friend"
      ? await getFriendInfo({ profile: ctx.profile, userId: input.userId })
      : await getContactInfo({ profile: ctx.profile, userId: input.userId });
  if (!row) {
    const label = scope.relationship === "friend" ? "Friend" : "Contact";
    throw notFound(`${label} not found in DB: ${input.userId}`);
  }
  return row;
}

export async function dbContactMessages(
  ctx: OpContext,
  scope: ContactScope,
  input: MessageQueryInput & { userId: string },
): Promise<{ userId: string; chatId: string; count: number; messages: unknown[] }> {
  const { profile } = ctx;
  const { userId } = input;
  const { sinceMs, untilMs, limit, newestFirst } = resolveMessageQueryOptions(input);
  const contact =
    scope.relationship === "friend"
      ? await getFriendInfo({ profile, userId })
      : await getContactInfo({ profile, userId });
  const threadId =
    contact && typeof contact.chatId === "string" && contact.chatId.trim() ? contact.chatId : userId;
  const rows = await listMessages({
    profile,
    threadId,
    threadType: "user",
    sinceMs,
    untilMs,
    limit,
    newestFirst,
  });
  return {
    userId,
    chatId: threadId,
    count: rows.length,
    messages: rows,
  };
}

export async function dbChatList(ctx: OpContext): Promise<unknown> {
  return listChats(ctx.profile);
}

export async function dbChatInfo(ctx: OpContext, input: { chatId: string; group?: boolean }): Promise<unknown> {
  const row = await getThreadInfo({
    profile: ctx.profile,
    threadId: input.chatId,
    threadType: input.group ? "group" : undefined,
  });
  if (!row) {
    throw notFound(`Chat not found in DB: ${input.chatId}`);
  }
  return row;
}

export async function dbChatMessages(
  ctx: OpContext,
  input: MessageQueryInput & { chatId: string; group?: boolean },
): Promise<{ chatId: string; threadType: string; count: number; messages: unknown[] }> {
  const threadType = await resolveStoredChatThreadType(ctx.profile, input.chatId, input.group);
  const { sinceMs, untilMs, limit, newestFirst } = resolveMessageQueryOptions(input);
  const rows = await listMessages({
    profile: ctx.profile,
    threadId: input.chatId,
    threadType,
    sinceMs,
    untilMs,
    limit,
    newestFirst,
  });
  return {
    chatId: input.chatId,
    threadType,
    count: rows.length,
    messages: rows,
  };
}

export async function dbMessageGet(ctx: OpContext, input: { id: string }): Promise<unknown> {
  const row = await getMessageById({ profile: ctx.profile, id: input.id });
  if (!row) {
    throw notFound(`Message not found in DB: ${input.id}`);
  }
  return row;
}

export type DbSyncMode = "all" | "groups" | "friends" | "chats" | "group" | "chat";

export const DB_SYNC_MODES: readonly DbSyncMode[] = ["all", "groups", "friends", "chats", "group", "chat"];

export type DbSyncInput = {
  mode: DbSyncMode;
  /** Messages per DM/chat window (modes all, chats, chat); default 200. */
  count?: string;
  groupId?: string;
  chatId?: string;
};

export async function dbSync(ctx: OpContext, input: DbSyncInput): Promise<DbSyncSummary> {
  const usesCount = input.mode === "all" || input.mode === "chats" || input.mode === "chat";
  const count = usesCount ? resolveSyncWindowCount(input.count) : 0;
  const api = await ctx.getApi();
  const listener = await ctx.ws.historyListener(api);
  return runDbSync({
    profile: ctx.profile,
    api,
    command: ctx.scope,
    listener,
    mode: input.mode,
    count,
    groupId: input.groupId,
    threadId: input.chatId,
    progress: ctx.progress,
    keepDbOpen: ctx.keepDbOpen,
  });
}
