// `friend` commands.
import { readCache } from "../store.js";
import { normalizeFriendLookupRows } from "../zalo-directory.js";
import type { OpContext } from "./context.js";

export async function friendList(ctx: OpContext): Promise<Array<Record<string, unknown>>> {
  const api = await ctx.getApi();
  return (await api.getAllFriends()) as unknown as Array<Record<string, unknown>>;
}

/** Text-mode columns of `friend list`. */
export function friendListRows(friends: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return friends.map((item) => ({
    userId: item.userId,
    displayName: item.displayName,
    username: item.username,
    phone: item.phoneNumber,
  }));
}

/** `friend find`: `rows` is the --json value; `raw` is what text mode prints when nothing matched. */
export async function friendFind(
  ctx: OpContext,
  input: { query: string },
): Promise<{ rows: Record<string, unknown>[]; raw: unknown }> {
  const { query } = input;
  const api = await ctx.getApi();
  let result: unknown;

  if (/^\d+$/.test(query.replace(/^\+/, ""))) {
    result = await api.findUser(query);
  } else {
    try {
      const withUsernameSearch = api as unknown as {
        findUserByUsername: (value: string) => Promise<unknown>;
      };
      result = await withUsernameSearch.findUserByUsername(query);
    } catch {
      const cache = await readCache(ctx.profile);
      const lowered = query.toLowerCase();
      const friends = cache.friends as Array<Record<string, string>>;
      const matched = friends.filter((item) =>
        [item.displayName, item.zaloName, item.username, item.userId, item.phoneNumber]
          .filter(Boolean)
          .some((value) => String(value).toLowerCase().includes(lowered)),
      );
      result = matched;
    }
  }

  return { rows: normalizeFriendLookupRows(result), raw: result };
}

export async function friendOnline(ctx: OpContext): Promise<unknown> {
  const api = await ctx.getApi();
  try {
    const data = await api.getFriendOnlines();
    return data.onlines;
  } catch (error) {
    // zca-js may throw JSON parse error for unexpected status payloads.
    // Fallback to active flags from friend list to keep command usable.
    const friends = await api.getAllFriends();
    const fallback = friends
      .filter(
        (friendItem) =>
          Number(friendItem.isActive) === 1 ||
          Number(friendItem.isActiveWeb) === 1 ||
          Number(friendItem.isActivePC) === 1,
      )
      .map((friendItem) => ({
        userId: friendItem.userId,
        status: "online",
        displayName: friendItem.displayName,
        source: "fallback_active_flags",
      }));

    ctx.warn(`Warning: friend online fallback used (${error instanceof Error ? error.message : String(error)})`);
    return fallback;
  }
}

export async function friendRecommendations(ctx: OpContext): Promise<unknown> {
  const api = await ctx.getApi();
  const data = await api.getFriendRecommendations();
  return data.recommItems;
}

export async function friendAdd(ctx: OpContext, input: { userId: string; message?: string }): Promise<unknown> {
  const api = await ctx.getApi();
  return api.sendFriendRequest(input.message ?? "Hello!", input.userId);
}

type UserIdInput = { userId: string };

export async function friendAccept(ctx: OpContext, input: UserIdInput): Promise<unknown> {
  return (await ctx.getApi()).acceptFriendRequest(input.userId);
}

export async function friendReject(ctx: OpContext, input: UserIdInput): Promise<unknown> {
  return (await ctx.getApi()).rejectFriendRequest(input.userId);
}

export async function friendCancel(ctx: OpContext, input: UserIdInput): Promise<unknown> {
  return (await ctx.getApi()).undoFriendRequest(input.userId);
}

export async function friendSent(ctx: OpContext): Promise<unknown> {
  return (await ctx.getApi()).getSentFriendRequest();
}

export async function friendRequestStatus(ctx: OpContext, input: UserIdInput): Promise<unknown> {
  return (await ctx.getApi()).getFriendRequestStatus(input.userId);
}

export async function friendRemove(ctx: OpContext, input: UserIdInput): Promise<unknown> {
  return (await ctx.getApi()).removeFriend(input.userId);
}

export async function friendAlias(ctx: OpContext, input: UserIdInput & { alias: string }): Promise<unknown> {
  return (await ctx.getApi()).changeFriendAlias(input.alias, input.userId);
}

export async function friendRemoveAlias(ctx: OpContext, input: UserIdInput): Promise<unknown> {
  return (await ctx.getApi()).removeFriendAlias(input.userId);
}

export async function friendAliases(ctx: OpContext): Promise<unknown> {
  return (await ctx.getApi()).getAliasList();
}

export async function friendBlock(ctx: OpContext, input: UserIdInput & { blocked: boolean }): Promise<unknown> {
  const api = await ctx.getApi();
  return input.blocked ? api.blockUser(input.userId) : api.unblockUser(input.userId);
}

export async function friendBlockFeed(ctx: OpContext, input: UserIdInput & { blocked: boolean }): Promise<unknown> {
  return (await ctx.getApi()).blockViewFeed(input.blocked, input.userId);
}

export async function friendBoards(ctx: OpContext, input: { conversationId: string }): Promise<unknown> {
  return (await ctx.getApi()).getFriendBoardList(input.conversationId);
}
