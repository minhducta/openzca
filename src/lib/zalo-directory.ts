// Account, friend and group lookups on the Zalo API (no output, no Commander).

import { Reactions, ThreadType, type API } from "zca-js";
import { readCache, writeCache } from "./store.js";
import { type GroupMentionMember } from "./group-mentions.js";
import { fetchAdaptiveObjectBatches } from "./adaptive-batch.js";
import { writeDebugLine } from "./debug-log.js";
import {
  collectIdsFromCacheEntries,
  parseBooleanFromEnv,
  parsePositiveIntFromEnv,
  toErrorText,
  withTimeout,
} from "./runtime.js";
import { asObject, getStringCandidate } from "./listen-inbound.js";
import type { DebugScope } from "./debug-log.js";
import { OpError } from "./errors.js";

export const EMOJI_REACTION_MAP: Record<string, Reactions> = {
  "❤️": Reactions.HEART,
  "❤": Reactions.HEART,
  "👍": Reactions.LIKE,
  "😆": Reactions.HAHA,
  "😂": Reactions.HAHA,
  "😮": Reactions.WOW,
  "😭": Reactions.CRY,
  "😡": Reactions.ANGRY,
};

export const LOOKUP_BATCH_SIZE = 5;
export const LOOKUP_RETRY_COUNT = 2;
export const LOOKUP_RETRY_DELAY_MS = 400;
export const LOOKUP_BATCH_DELAY_MS = 75;

export async function fetchGroupInfoRecords(
  api: API,
  groupIds: readonly string[],
): Promise<Map<string, Record<string, unknown>>> {
  const { values } = await fetchAdaptiveObjectBatches<Record<string, unknown>>(groupIds, {
    fetchBatch: async (keys) => {
      const response = await api.getGroupInfo(keys);
      return (response.gridInfoMap ?? {}) as Record<string, Record<string, unknown> | undefined>;
    },
    initialBatchSize: LOOKUP_BATCH_SIZE,
    maxRetries: LOOKUP_RETRY_COUNT,
    retryDelayMs: LOOKUP_RETRY_DELAY_MS,
    batchDelayMs: LOOKUP_BATCH_DELAY_MS,
  });
  return values;
}

export async function fetchGroupInfoRecord(
  api: API,
  groupId: string,
): Promise<Record<string, unknown>> {
  const groups = await fetchGroupInfoRecords(api, [groupId]);
  const group = groups.get(groupId);
  if (!group) {
    throw new OpError("not_found", `Group not found: ${groupId}`);
  }
  return group;
}

export async function fetchGroupMemberProfiles(
  api: API,
  memberIds: readonly string[],
): Promise<Map<string, {
  id?: string;
  displayName?: string;
  zaloName?: string;
  avatar?: string;
  accountStatus?: number;
}>> {
  const { values } = await fetchAdaptiveObjectBatches<{
    id?: string;
    displayName?: string;
    zaloName?: string;
    avatar?: string;
    accountStatus?: number;
  }>(memberIds, {
    fetchBatch: async (keys) => {
      const response = await api.getGroupMembersInfo(keys);
      return (response.profiles ?? {}) as Record<string, {
        id?: string;
        displayName?: string;
        zaloName?: string;
        avatar?: string;
        accountStatus?: number;
      } | undefined>;
    },
    initialBatchSize: LOOKUP_BATCH_SIZE,
    maxRetries: LOOKUP_RETRY_COUNT,
    retryDelayMs: LOOKUP_RETRY_DELAY_MS,
    batchDelayMs: LOOKUP_BATCH_DELAY_MS,
  });
  return values;
}

export async function resolveUploadThreadType(
  api: API,
  profile: string,
  threadId: string,
  groupFlag: boolean | undefined,
  command?: DebugScope,
): Promise<{ type: ThreadType; reason: string }> {
  if (groupFlag) {
    return { type: ThreadType.Group, reason: "explicit_group_flag" };
  }

  const autoDetectEnabled = parseBooleanFromEnv("OPENZCA_UPLOAD_AUTO_THREAD_TYPE", false);
  if (!autoDetectEnabled) {
    return { type: ThreadType.User, reason: "auto_detect_disabled" };
  }

  try {
    const cache = await readCache(profile);
    const groupIds = collectIdsFromCacheEntries(cache.groups, ["groupId", "grid", "threadId", "id"]);
    if (groupIds.has(threadId)) {
      return { type: ThreadType.Group, reason: "cache_group_match" };
    }

    const friendIds = collectIdsFromCacheEntries(cache.friends, ["userId", "uid", "id", "threadId"]);
    if (friendIds.has(threadId)) {
      return { type: ThreadType.User, reason: "cache_friend_match" };
    }
  } catch (error) {
    writeDebugLine(
      "msg.upload.thread_type.cache_error",
      {
        profile,
        threadId,
        message: toErrorText(error),
      },
      command,
    );
  }

  const probeEnabled = parseBooleanFromEnv("OPENZCA_UPLOAD_GROUP_PROBE", true);
  if (!probeEnabled) {
    return { type: ThreadType.User, reason: "probe_disabled" };
  }

  const probeTimeoutMs = parsePositiveIntFromEnv("OPENZCA_UPLOAD_GROUP_PROBE_TIMEOUT_MS", 5_000);
  try {
    const groupInfo = (await withTimeout(
      api.getGroupInfo(threadId),
      probeTimeoutMs,
      `Timed out waiting ${probeTimeoutMs}ms while probing group thread type.`,
    )) as { gridInfoMap?: Record<string, unknown> };

    if (groupInfo?.gridInfoMap?.[threadId]) {
      return { type: ThreadType.Group, reason: "probe_group_match" };
    }
  } catch (error) {
    writeDebugLine(
      "msg.upload.thread_type.probe_error",
      {
        profile,
        threadId,
        message: toErrorText(error),
      },
      command,
    );
  }

  return { type: ThreadType.User, reason: "default_user" };
}

export function parseReaction(input: string): Reactions {
  const normalized = input.trim();

  if (EMOJI_REACTION_MAP[normalized]) {
    return EMOJI_REACTION_MAP[normalized];
  }

  const enumValue = (Reactions as Record<string, string>)[
    normalized.toUpperCase().replace(/[\s-]/g, "_")
  ];
  // NONE is "": removes the reactions of this account on the message.
  if (enumValue !== undefined) {
    return enumValue as Reactions;
  }

  const values = new Set<string>(Object.values(Reactions));
  if (values.has(normalized)) {
    return normalized as Reactions;
  }

  throw new OpError("bad_request", 
    `Unsupported reaction \"${input}\". Use emoji (e.g. ❤️) or one of Reactions enum values.`,
  );
}

export function formatDateOnly(input: Date): string {
  const y = input.getUTCFullYear();
  const m = String(input.getUTCMonth() + 1).padStart(2, "0");
  const d = String(input.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function normalizeAccountInfo(rawValue: unknown): {
  raw: unknown;
  profile: Record<string, unknown>;
  userId: string;
  displayName: string;
} {
  const raw = rawValue as Record<string, unknown> | null | undefined;
  const profileCandidate =
    raw && typeof raw === "object" && raw.profile && typeof raw.profile === "object"
      ? (raw.profile as Record<string, unknown>)
      : ((raw ?? {}) as Record<string, unknown>);

  const userId =
    String(
      profileCandidate.userId ??
        profileCandidate.uid ??
        profileCandidate.userKey ??
        profileCandidate.id ??
        "",
    ) || "";
  const displayName =
    String(
      profileCandidate.displayName ??
        profileCandidate.zaloName ??
        profileCandidate.username ??
        profileCandidate.name ??
        "",
    ) || "";

  return {
    raw: rawValue,
    profile: profileCandidate,
    userId,
    displayName,
  };
}

export function normalizeMeInfoOutput(rawValue: unknown): Record<string, unknown> {
  const info = normalizeAccountInfo(rawValue);
  const avatar = getStringCandidate(info.profile, [
    "avatar",
    "avatarUrl",
    "avatar_url",
    "thumbSrc",
    "thumb",
  ]);

  return {
    ...info.profile,
    userId: info.userId || undefined,
    displayName: info.displayName || undefined,
    avatar: avatar || undefined,
  };
}

export async function buildGroupsDetailed(api: API): Promise<any[]> {
  const groups = await api.getAllGroups();
  const ids = Object.keys(groups.gridVerMap ?? {});
  if (ids.length === 0) return [];

  const info = await fetchGroupInfoRecords(api, ids);
  return ids
    .map((id) => info.get(id))
    .filter((item): item is NonNullable<typeof item> => Boolean(item));
}

export function normalizeGroupMemberId(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(Math.trunc(value));
  }
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed) return "";
  return trimmed.replace(/_\d+$/, "");
}

export type GroupMemberSnapshotRow = GroupMentionMember & {
  avatar?: string;
  accountStatus?: number;
  rawJson?: string;
};

export async function listGroupMemberRows(
  api: API,
  groupId: string,
  preloadedGroupInfo?: Record<string, unknown>,
): Promise<GroupMemberSnapshotRow[]> {
  const groupInfo = preloadedGroupInfo ?? await fetchGroupInfoRecord(api, groupId);
  if (!groupInfo) {
    throw new OpError("not_found", `Group not found: ${groupId}`);
  }

  const idsFromMemberIds = Array.isArray(groupInfo.memberIds)
    ? groupInfo.memberIds.map((id) => normalizeGroupMemberId(id)).filter(Boolean)
    : [];
  const memVerList = (groupInfo as { memVerList?: unknown }).memVerList;
  const idsFromMemVerList = Array.isArray(memVerList)
    ? memVerList.map((id) => normalizeGroupMemberId(id)).filter(Boolean)
    : [];

  const currentMems = Array.isArray(groupInfo.currentMems) ? groupInfo.currentMems : [];
  const currentMemberMap = new Map<string, { displayName: string; zaloName: string }>();
  for (const member of currentMems) {
    const userId = normalizeGroupMemberId(member.id);
    if (!userId) continue;
    currentMemberMap.set(userId, {
      displayName: member.dName?.trim() || member.zaloName?.trim() || "",
      zaloName: member.zaloName?.trim() || "",
    });
  }

  const ids = Array.from(
    new Set<string>([
      ...idsFromMemberIds,
      ...idsFromMemVerList,
      ...Array.from(currentMemberMap.keys()),
    ]),
  );

  const profileLookup = ids.length > 0
    ? await fetchGroupMemberProfiles(api, ids)
    : new Map<string, {
        id?: string;
        displayName?: string;
        zaloName?: string;
        avatar?: string;
        accountStatus?: number;
      }>();
  const profileMap = new Map<
    string,
    {
      displayName?: string;
      zaloName?: string;
      avatar?: string;
      accountStatus?: number;
      rawJson?: string;
    }
  >();
  for (const [key, profile] of profileLookup.entries()) {
    if (!profile) continue;
    const normalizedKey = normalizeGroupMemberId(key);
    if (normalizedKey && !profileMap.has(normalizedKey)) {
      profileMap.set(normalizedKey, {
        ...profile,
        rawJson: JSON.stringify(profile),
      });
    }
    const profileId = normalizeGroupMemberId(profile.id);
    if (profileId && !profileMap.has(profileId)) {
      profileMap.set(profileId, {
        ...profile,
        rawJson: JSON.stringify(profile),
      });
    }
  }

  return ids.map((id) => ({
    userId: id,
    displayName: profileMap.get(id)?.displayName ?? currentMemberMap.get(id)?.displayName ?? "",
    zaloName: profileMap.get(id)?.zaloName ?? currentMemberMap.get(id)?.zaloName ?? "",
    avatar: profileMap.get(id)?.avatar,
    accountStatus: profileMap.get(id)?.accountStatus,
    rawJson: profileMap.get(id)?.rawJson,
  }));
}

export async function listGroupMentionMembers(api: API, threadId: string): Promise<GroupMentionMember[]> {
  return await listGroupMemberRows(api, threadId);
}

export async function refreshCacheForProfile(profile: string, api: API): Promise<{ friends: number; groups: number }> {
  const [friends, groups] = await Promise.all([
    api.getAllFriends(),
    buildGroupsDetailed(api),
  ]);

  await writeCache(profile, {
    friends,
    groups,
    updatedAt: new Date().toISOString(),
  });

  return {
    friends: friends.length,
    groups: groups.length,
  };
}

export function normalizeFriendLookupRows(value: unknown): Record<string, unknown>[] {
  const queue: unknown[] = [value];
  const rows: Record<string, unknown>[] = [];
  const seen = new Set<string>();

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current) {
      continue;
    }

    if (Array.isArray(current)) {
      queue.push(...current);
      continue;
    }

    const record = asObject(current);
    if (!record) {
      continue;
    }

    for (const nestedKey of [
      "data",
      "user",
      "users",
      "items",
      "results",
      "profiles",
      "friends",
      "friend",
      "profile",
      "info",
    ]) {
      if (record[nestedKey] !== undefined && record[nestedKey] !== null) {
        queue.push(record[nestedKey]);
      }
    }

    const userId = getStringCandidate(record, [
      "userId",
      "uid",
      "user_id",
      "userKey",
      "id",
    ]);
    const displayName = getStringCandidate(record, [
      "displayName",
      "zaloName",
      "name",
      "username",
    ]);
    const avatar = getStringCandidate(record, [
      "avatar",
      "avatarUrl",
      "avatar_url",
      "thumbSrc",
      "thumb",
    ]);

    if (!userId && !displayName) {
      continue;
    }

    const normalized: Record<string, unknown> = {
      ...record,
    };
    if (userId) normalized.userId = userId;
    if (displayName) normalized.displayName = displayName;
    if (avatar) normalized.avatar = avatar;

    const dedupeKey = userId || `${displayName}|${avatar}`;
    if (seen.has(dedupeKey)) {
      continue;
    }
    seen.add(dedupeKey);
    rows.push(normalized);
  }

  return rows;
}
