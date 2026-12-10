// `db sync`: imports groups, friends and chat windows from Zalo into the local DB.

import type { ListenerLike } from "./listener-ipc.js";
import { type API } from "zca-js";
import {
  closeDb,
  getContactInfo,
  getThreadInfo,
  persistContact,
  persistMessage,
  persistSelfProfile,
  persistThread,
  resolveDbPath,
  resolveScopeThreadId,
  setSyncState,
} from "./db.js";
import { buildGroupsDetailed, fetchGroupInfoRecord, normalizeMeInfoOutput } from "./zalo-directory.js";
import { normalizeCachedId, parsePositiveIntOption, toErrorText } from "./runtime.js";
import { persistFriendDirectory, persistGroupMembersSnapshot } from "./db-helpers.js";
import {
  RecentThreadMessage,
  crawlGroupHistoryViaListener,
  fetchRecentGroupMessagesViaApi,
  fetchRecentUserMessagesAcrossThreads,
  fetchRecentUserMessagesViaListener,
  toDbRecordFromRecentMessage,
} from "./history.js";
import type { DebugScope } from "./debug-log.js";
import { OpError } from "./errors.js";

export type SyncProgressReporter = (message: string) => void;

export type DbSyncSummary = {
  profile: string;
  dbPath: string;
  windowCount?: number;
  groupsSynced: number;
  groupMessagesImported: number;
  friendsSynced: number;
  chatsSynced: number;
  dmMessagesImported: number;
  syncState: Record<string, unknown>[];
};

export function createDbSyncSummary(profile: string, dbPath: string, count?: number): DbSyncSummary {
  return {
    profile,
    dbPath,
    windowCount: count,
    groupsSynced: 0,
    groupMessagesImported: 0,
    friendsSynced: 0,
    chatsSynced: 0,
    dmMessagesImported: 0,
    syncState: [],
  };
}

export function resolveSyncWindowCount(value?: string): number {
  return parsePositiveIntOption("--count", value) ?? 200;
}

export async function collectConversationIds(api: API): Promise<{
  pinnedIds: Set<string>;
  hiddenIds: Set<string>;
}> {
  let pinnedIds = new Set<string>();
  let hiddenIds = new Set<string>();

  try {
    const pins = await api.getPinConversations();
    pinnedIds = new Set((pins.conversations ?? []).map((value) => String(value)));
  } catch {
    // Best effort metadata.
  }

  try {
    const hidden = await api.getHiddenConversations();
    hiddenIds = new Set((hidden.threads ?? []).map((item) => String(item.thread_id)));
  } catch {
    // Best effort metadata.
  }

  return { pinnedIds, hiddenIds };
}

export async function prepareDbGroupTarget(params: {
  profile: string;
  api: API;
  groupId: string;
  group?: Record<string, unknown>;
  title?: string;
  rawJson?: string;
  pinnedIds: Set<string>;
  hiddenIds: Set<string>;
  hydrateMembers?: boolean;
}): Promise<{ memberSnapshotError?: string }> {
  await persistThread({
    profile: params.profile,
    scopeThreadId: params.groupId,
    rawThreadId: params.groupId,
    threadType: "group",
    title: params.title,
    isPinned: params.pinnedIds.has(params.groupId),
    isHidden: params.hiddenIds.has(params.groupId),
    rawJson: params.rawJson,
  });
  if (params.hydrateMembers === false) {
    return {};
  }
  try {
    await persistGroupMembersSnapshot(params.profile, params.groupId, params.api, params.group);
    return {};
  } catch (error) {
    return { memberSnapshotError: toErrorText(error) };
  }
}

export function resolveContactDisplayName(params: {
  userId: string;
  displayName?: string;
  zaloName?: string;
  fallbackTitle?: string;
}): string | undefined {
  return params.displayName?.trim()
    || params.zaloName?.trim()
    || params.fallbackTitle?.trim()
    || params.userId.trim()
    || undefined;
}

export async function persistLiveDmContact(params: {
  profile: string;
  api: API;
  peerId: string;
  senderDisplayName?: string;
  senderName?: string;
  timestampMs: number;
  rawJson?: string;
}): Promise<void> {
  if (!params.peerId) {
    return;
  }

  let displayName = params.senderDisplayName?.trim() || undefined;
  let zaloName = params.senderName?.trim() || undefined;
  let avatar: string | undefined;
  let accountStatus: number | undefined;
  let rawJson = params.rawJson;

  const existing = await getContactInfo({
    profile: params.profile,
    userId: params.peerId,
  });
  if (!displayName || !existing?.avatar) {
    try {
      const response = await params.api.getUserInfo(params.peerId);
      const profiles = (response.changed_profiles ?? {}) as Record<string, Record<string, unknown> | undefined>;
      const profile =
        profiles[params.peerId]
        ?? profiles[`${params.peerId}_0`]
        ?? Object.values(profiles).find((value) => normalizeCachedId(value?.userId ?? value?.uid) === params.peerId)
        ?? undefined;
      if (profile) {
        displayName =
          displayName
          || (typeof profile.displayName === "string" && profile.displayName.trim() ? profile.displayName.trim() : undefined)
          || (typeof profile.display_name === "string" && profile.display_name.trim() ? profile.display_name.trim() : undefined);
        zaloName =
          zaloName
          || (typeof profile.zaloName === "string" && profile.zaloName.trim() ? profile.zaloName.trim() : undefined)
          || (typeof profile.zalo_name === "string" && profile.zalo_name.trim() ? profile.zalo_name.trim() : undefined);
        avatar =
          typeof profile.avatar === "string" && profile.avatar.trim()
            ? profile.avatar.trim()
            : undefined;
        accountStatus =
          typeof profile.accountStatus === "number" && Number.isFinite(profile.accountStatus)
            ? Math.trunc(profile.accountStatus)
            : undefined;
        rawJson = JSON.stringify(profile);
      }
    } catch {
      // Best-effort enrichment only.
    }
  }

  const title = resolveContactDisplayName({
    userId: params.peerId,
    displayName,
    zaloName,
    fallbackTitle: typeof existing?.title === "string" ? existing.title : undefined,
  });
  await persistContact({
    profile: params.profile,
    userId: params.peerId,
    displayName,
    zaloName,
    avatar,
    accountStatus,
    relationship: "seen_dm",
    firstSeenAtMs: params.timestampMs,
    lastSeenAtMs: params.timestampMs,
    rawJson,
  });
  await persistThread({
    profile: params.profile,
    scopeThreadId: params.peerId,
    rawThreadId: params.peerId,
    threadType: "user",
    peerId: params.peerId,
    title,
    rawJson,
  });
}

export function extractGroupTitle(record: Record<string, unknown> | undefined): string | undefined {
  if (!record) {
    return undefined;
  }
  return typeof record.name === "string" && record.name.trim()
    ? record.name.trim()
    : typeof record.groupName === "string" && record.groupName.trim()
      ? record.groupName.trim()
      : undefined;
}

export async function findGroupDirectoryEntry(api: API, groupId: string): Promise<Record<string, unknown> | undefined> {
  const groups = await buildGroupsDetailed(api);
  return groups.find((item) => {
    const record = item as Record<string, unknown>;
    return normalizeCachedId(record.groupId ?? record.grid ?? record.threadId ?? record.id) === groupId;
  }) as Record<string, unknown> | undefined;
}

export async function hydrateUnknownLiveGroup(params: {
  profile: string;
  api: API;
  groupId: string;
  fallbackTitle?: string;
}): Promise<void> {
  const existing = await getThreadInfo({
    profile: params.profile,
    threadId: params.groupId,
    threadType: "group",
  });
  if (existing && (existing.title || (typeof existing.memberCount === "number" && existing.memberCount > 0))) {
    return;
  }

  let group: Record<string, unknown> | undefined;
  let title = params.fallbackTitle?.trim() || undefined;

  try {
    const info = await params.api.getGroupInfo(params.groupId);
    group = info.gridInfoMap[params.groupId] as Record<string, unknown> | undefined;
    title = extractGroupTitle(group) ?? title;
  } catch {
    // Fall through to the directory fallback below.
  }

  if (!group || !title) {
    try {
      const directoryGroup = await findGroupDirectoryEntry(params.api, params.groupId);
      if (directoryGroup) {
        group = group ?? directoryGroup;
        title = extractGroupTitle(directoryGroup) ?? title;
      }
    } catch {
      // Best-effort fallback only.
    }
  }

  if (group || title) {
    await prepareDbGroupTarget({
      profile: params.profile,
      api: params.api,
      groupId: params.groupId,
      group,
      title,
      rawJson: group ? JSON.stringify(group) : undefined,
      pinnedIds: new Set<string>(),
      hiddenIds: new Set<string>(),
      hydrateMembers: Boolean(group),
    });
    return;
  }

  if (params.fallbackTitle?.trim()) {
    await persistThread({
      profile: params.profile,
      scopeThreadId: params.groupId,
      rawThreadId: params.groupId,
      threadType: "group",
      title: params.fallbackTitle.trim(),
    });
  }
}

export async function syncDbGroupHistoryFull(params: {
  /** WebSocket for old_messages; defaults to api.listener. */
  listener?: ListenerLike;
  profile: string;
  api: API;
  selfId: string;
  targetGroupIds: Set<string>;
  titleById: Map<string, string | undefined>;
  summary: DbSyncSummary;
  progress?: SyncProgressReporter;
}): Promise<void> {
  if (params.targetGroupIds.size === 0) {
    return;
  }

  const getStoredGroupMessageCount = async (): Promise<number> => {
    let total = 0;
    for (const groupId of params.targetGroupIds) {
      const row = await getThreadInfo({
        profile: params.profile,
        threadId: groupId,
        threadType: "group",
      });
      const count =
        row && typeof row.messageCount === "number" && Number.isFinite(row.messageCount)
          ? row.messageCount
          : 0;
      total += count;
    }
    return total;
  };

  const persistMessages = async (messages: RecentThreadMessage[]) => {
    for (const message of messages) {
      if (!params.targetGroupIds.has(message.threadId)) {
        continue;
      }
      processed += 1;
      await persistMessage(
        toDbRecordFromRecentMessage({
          profile: params.profile,
          message,
          source: "sync_group",
          selfId: params.selfId,
          title: params.titleById.get(message.threadId),
        }),
      );
    }
  };

  const beforeCount = await getStoredGroupMessageCount();
  let processed = 0;
  let completeness = "complete";
  let stopReason = "exhausted";
  let pagesRequested = 0;
  let listenerImportedCount = 0;

  try {
    params.progress?.(`syncing full history for ${params.targetGroupIds.size} group(s)`);
    const result = await crawlGroupHistoryViaListener(params.api, {
      listener: params.listener,
      maxPages: Number.MAX_SAFE_INTEGER,
      idleTimeoutMs: 15_000,
      onMessages: persistMessages,
      onPage: ({ pagesRequested, filteredCount }) => {
        params.progress?.(
          `groups page ${pagesRequested}: batch ${filteredCount}, processed ${processed}`,
        );
      },
    });
    completeness =
      result.stopReason === "exhausted"
        ? "complete"
        : result.stopReason === "max_pages" || result.stopReason === "timeout"
          ? "partial"
          : "window";
    stopReason = result.stopReason;
    pagesRequested = result.pagesRequested;
    listenerImportedCount = (await getStoredGroupMessageCount()) - beforeCount;
  } catch (error) {
    stopReason = `fallback_window:${toErrorText(error)}`;
    completeness = "window";
  }

  const fallbackCount = 200;
  params.progress?.(`merging recent group API window (${fallbackCount} per group)`);
  const beforeApiCount = await getStoredGroupMessageCount();
  const topoffErrors: { groupId: string; error: string }[] = [];
  for (const groupId of params.targetGroupIds) {
    try {
      const messages = await fetchRecentGroupMessagesViaApi(
        params.api,
        groupId,
        fallbackCount,
        params.listener ?? params.api.listener,
      );
      await persistMessages(messages);
      params.progress?.(`group ${groupId}: fetched ${messages.length} message(s) from group history API`);
    } catch (error) {
      const message = toErrorText(error);
      topoffErrors.push({ groupId, error: message });
      params.progress?.(`group ${groupId}: group history API skipped (${message})`);
    }
  }
  const afterCount = await getStoredGroupMessageCount();
  const apiAddedCount = afterCount - beforeApiCount;
  if (apiAddedCount > 0) {
    completeness = "window";
    if (stopReason === "exhausted" && listenerImportedCount === 0) {
      stopReason = "fallback_window:empty_listener_result";
    } else if (stopReason === "exhausted") {
      stopReason = "window_topoff:listener_incomplete";
    }
  }
  const imported = Math.max(afterCount - beforeCount, 0);

  for (const groupId of params.targetGroupIds) {
    await setSyncState({
      profile: params.profile,
      scopeThreadId: groupId,
      threadType: "group",
      status: "synced",
      completeness,
    });
  }

  params.summary.groupsSynced += params.targetGroupIds.size;
  params.summary.groupMessagesImported += imported;
  params.summary.syncState.push({
    kind: "groups",
    groups: params.targetGroupIds.size,
    imported,
    completeness,
    stopReason,
    pagesRequested,
    topoffErrors,
  });
}

export async function syncDbFriendDirectory(params: {
  profile: string;
  api: API;
  summary: DbSyncSummary;
  progress?: SyncProgressReporter;
}): Promise<Map<string, string>> {
  params.progress?.("syncing friend directory");
  const names = await persistFriendDirectory(params.profile, params.api);
  params.summary.friendsSynced += names.size;
  params.progress?.(`friend directory synced: ${names.size} friend(s)`);
  params.summary.syncState.push({
    kind: "friends",
    imported: names.size,
  });
  return names;
}

export async function syncDbChatThread(params: {
  /** WebSocket for old_messages; defaults to api.listener. */
  listener?: ListenerLike;
  profile: string;
  api: API;
  selfId: string;
  threadId: string;
  count: number;
  title?: string;
  pinnedIds: Set<string>;
  hiddenIds: Set<string>;
  summary: DbSyncSummary;
  progress?: SyncProgressReporter;
}): Promise<void> {
  const scopeThreadId = resolveScopeThreadId({
    threadType: "user",
    rawThreadId: params.threadId,
    senderId: params.selfId,
    toId: params.threadId,
    selfId: params.selfId,
  });

  await persistThread({
    profile: params.profile,
    scopeThreadId,
    rawThreadId: params.threadId,
    threadType: "user",
    peerId: scopeThreadId,
    title: params.title,
    isPinned: params.pinnedIds.has(params.threadId) || params.pinnedIds.has(scopeThreadId),
    isHidden: params.hiddenIds.has(params.threadId) || params.hiddenIds.has(scopeThreadId),
  });

  const messages = await fetchRecentUserMessagesViaListener(
    params.api,
    params.threadId,
    params.count,
    params.listener ?? params.api.listener,
  );
  for (const message of messages) {
    await persistMessage(
      toDbRecordFromRecentMessage({
        profile: params.profile,
        message,
        source: "sync_dm_best_effort",
        selfId: params.selfId,
        title: params.title,
      }),
    );
  }

  await setSyncState({
    profile: params.profile,
    scopeThreadId,
    threadType: "user",
    status: "synced",
    completeness: "best_effort",
  });

  params.summary.chatsSynced += 1;
  params.summary.dmMessagesImported += messages.length;
  params.progress?.(`chat ${scopeThreadId}: imported ${messages.length} message(s)`);
  params.summary.syncState.push({
    kind: "chat",
    chatId: scopeThreadId,
    rawThreadId: params.threadId,
    imported: messages.length,
    completeness: "best_effort",
  });
}

export async function syncDbChatsBestEffort(params: {
  /** WebSocket for old_messages; defaults to api.listener. */
  listener?: ListenerLike;
  profile: string;
  api: API;
  selfId: string;
  count: number;
  titleById: Map<string, string>;
  pinnedIds: Set<string>;
  hiddenIds: Set<string>;
  summary: DbSyncSummary;
  progress?: SyncProgressReporter;
}): Promise<void> {
  const scanLimit = Math.max(params.count * 10, 500);
  params.progress?.(`scanning recent DM/chat windows (target window ${params.count}, scan limit ${scanLimit})`);
  const messages = await fetchRecentUserMessagesAcrossThreads(
    params.api,
    scanLimit,
    params.listener ?? params.api.listener,
  );
  const seenScopes = new Set<string>();

  for (const message of messages) {
    const title = params.titleById.get(message.threadId);
    const record = toDbRecordFromRecentMessage({
      profile: params.profile,
      message,
      source: "sync_dm_best_effort",
      selfId: params.selfId,
      title,
    });

    await persistThread({
      profile: params.profile,
      scopeThreadId: record.scopeThreadId,
      rawThreadId: record.rawThreadId,
      threadType: "user",
      peerId: record.scopeThreadId,
      title,
      isPinned:
        params.pinnedIds.has(record.rawThreadId) || params.pinnedIds.has(record.scopeThreadId),
      isHidden:
        params.hiddenIds.has(record.rawThreadId) || params.hiddenIds.has(record.scopeThreadId),
    });
    await persistMessage(record);

    if (!seenScopes.has(record.scopeThreadId)) {
      seenScopes.add(record.scopeThreadId);
      await setSyncState({
        profile: params.profile,
        scopeThreadId: record.scopeThreadId,
        threadType: "user",
        status: "synced",
        completeness: "best_effort",
      });
    }
  }

  params.summary.chatsSynced += seenScopes.size;
  params.summary.dmMessagesImported += messages.length;
  params.progress?.(`chat scan finished: ${messages.length} message(s) across ${seenScopes.size} chat(s)`);
  params.summary.syncState.push({
    kind: "chats",
    imported: messages.length,
    chats: seenScopes.size,
    completeness: "best_effort",
  });
}

export async function runDbSync(params: {
  /** WebSocket for old_messages; defaults to api.listener. */
  listener?: ListenerLike;
  profile: string;
  api: API;
  command?: DebugScope;
  /** Leave the profile's DB worker open afterwards (long-running server). */
  keepDbOpen?: boolean;
  mode: "all" | "groups" | "friends" | "chats" | "group" | "chat";
  count: number;
  groupId?: string;
  threadId?: string;
  progress?: SyncProgressReporter;
}): Promise<DbSyncSummary> {
  const { profile, api } = params;
  try {
    const dbPath = await resolveDbPath(profile);
    params.progress?.(`starting sync for profile ${profile}`);
    const summary = createDbSyncSummary(
      profile,
      dbPath,
      params.mode === "all" || params.mode === "chats" || params.mode === "chat" ? params.count : undefined,
    );
    const selfId = api.getOwnId();
    const selfInfo = normalizeMeInfoOutput(await api.fetchAccountInfo());
    await persistSelfProfile({
      profile,
      userId: selfId,
      displayName:
        typeof selfInfo.displayName === "string" && selfInfo.displayName.trim()
          ? selfInfo.displayName.trim()
          : undefined,
      infoJson: JSON.stringify(selfInfo),
    });
    const { pinnedIds, hiddenIds } = await collectConversationIds(api);

    let friendNames = new Map<string, string>();

    if (params.mode === "all" || params.mode === "friends" || params.mode === "chats") {
      friendNames = await syncDbFriendDirectory({
        profile,
        api,
        summary,
        progress: params.progress,
      });
    }

    if (params.mode === "all" || params.mode === "groups") {
      const groups = await api.getAllGroups();
      const groupIds = Object.keys(groups.gridVerMap ?? {});
      const targetGroupIds = new Set<string>();
      const titleById = new Map<string, string | undefined>();
      params.progress?.(`syncing group directory for ${groupIds.length} group(s)`);
      for (const groupId of groupIds) {
        let group: Record<string, unknown> | undefined;
        let title: string | undefined;
        try {
          try {
            group = await fetchGroupInfoRecord(api, groupId);
            title = extractGroupTitle(group);
          } catch (error) {
            const message = toErrorText(error);
            params.progress?.(`group ${groupId}: metadata unavailable (${message}), continuing`);
            summary.syncState.push({
              kind: "group",
              groupId,
              status: "warning",
              stage: "metadata",
              error: message,
            });
          }
          const { memberSnapshotError } = await prepareDbGroupTarget({
            profile,
            api,
            groupId,
            group,
            title,
            rawJson: group ? JSON.stringify(group) : undefined,
            pinnedIds,
            hiddenIds,
            hydrateMembers: Boolean(group),
          });
          if (memberSnapshotError) {
            params.progress?.(`group ${groupId}: member snapshot unavailable (${memberSnapshotError}), continuing`);
            summary.syncState.push({
              kind: "group",
              groupId,
              status: "warning",
              stage: "members",
              error: memberSnapshotError,
            });
          }
          targetGroupIds.add(groupId);
          titleById.set(groupId, title);
        } catch (error) {
          const message = toErrorText(error);
          params.progress?.(`group ${groupId}: skipped (${message})`);
          await setSyncState({
            profile,
            scopeThreadId: groupId,
            threadType: "group",
            status: "error",
            error: message,
          });
          summary.syncState.push({
            kind: "group",
            groupId,
            status: "error",
            stage: "prepare",
            error: message,
          });
        }
      }
      await syncDbGroupHistoryFull({
        listener: params.listener,
        profile,
        api,
        selfId,
        targetGroupIds,
        titleById,
        summary,
        progress: params.progress,
      });
    }

    if (params.mode === "group") {
      if (!params.groupId) {
        throw new OpError("bad_request", "Missing group id for db sync group.");
      }
      const group = await fetchGroupInfoRecord(api, params.groupId);
      const title = extractGroupTitle(group);
      const { memberSnapshotError } = await prepareDbGroupTarget({
        profile,
        api,
        groupId: params.groupId,
        group,
        title,
        rawJson: group ? JSON.stringify(group) : undefined,
        pinnedIds,
        hiddenIds,
        hydrateMembers: Boolean(group),
      });
      if (memberSnapshotError) {
        params.progress?.(`group ${params.groupId}: member snapshot unavailable (${memberSnapshotError}), continuing`);
        summary.syncState.push({
          kind: "group",
          groupId: params.groupId,
          status: "warning",
          stage: "members",
          error: memberSnapshotError,
        });
      }
      await syncDbGroupHistoryFull({
        listener: params.listener,
        profile,
        api,
        selfId,
        targetGroupIds: new Set([params.groupId]),
        titleById: new Map([[params.groupId, title]]),
        summary,
        progress: params.progress,
      });
    }

    if (params.mode === "chat") {
      if (!params.threadId) {
        throw new OpError("bad_request", "Missing chat id for db sync chat.");
      }
      if (friendNames.size === 0) {
        friendNames = await persistFriendDirectory(profile, api);
      }
      await syncDbChatThread({
        listener: params.listener,
        profile,
        api,
        selfId,
        threadId: params.threadId,
        count: params.count,
        title: friendNames.get(params.threadId),
        pinnedIds,
        hiddenIds,
        summary,
        progress: params.progress,
      });
    }

    if (params.mode === "all" || params.mode === "chats") {
      if (friendNames.size === 0) {
        friendNames = await persistFriendDirectory(profile, api);
      }
      await syncDbChatsBestEffort({
        listener: params.listener,
        profile,
        api,
        selfId,
        count: params.count,
        titleById: friendNames,
        pinnedIds,
        hiddenIds,
        summary,
        progress: params.progress,
      });
    }

    params.progress?.(
      `done: groups=${summary.groupsSynced}, groupMessages=${summary.groupMessagesImported}, friends=${summary.friendsSynced}, chats=${summary.chatsSynced}, dmMessages=${summary.dmMessagesImported}`,
    );

    return summary;
  } finally {
    if (!params.keepDbOpen) {
      await closeDb(profile);
    }
  }
}
