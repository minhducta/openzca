// Endpoint table of `zca serve`: one entry per exposed CLI command. Paths are relative to
// /v1/profiles/{profile}. GET reads (query string), POST changes state (JSON or multipart body).
// Every handler calls the same op as the CLI command, so the response equals the command's --json value.
import * as auth from "../ops/auth.js";
import type { OpContext } from "../ops/context.js";
import * as db from "../ops/db.js";
import * as friend from "../ops/friend.js";
import * as group from "../ops/group.js";
import * as me from "../ops/me.js";
import * as msg from "../ops/msg.js";
import * as sticker from "../ops/sticker.js";
import { HttpError } from "./errors.js";

/**
 * Field types: `id` Zalo-style id ([A-Za-z0-9_-], ≤128), `text` any string, `bool`, `int` (passed on as
 * a string, like the CLI option), `list` / `ids` (array, or repeated / comma-separated in a query),
 * `json` (object or JSON string, passed on as a JSON string). A trailing `!` marks a required field.
 */
type FieldType = "id" | "text" | "bool" | "int" | "list" | "ids" | "json";
type FieldSpec = `${FieldType}` | `${FieldType}!`;

/** "read": parallel (capped); "write": serial per profile with a minimum gap; "local": no Zalo call. */
export type Lane = "read" | "write" | "local";

export type RouteDef = {
  method: "GET" | "POST";
  path: string;
  lane: Lane;
  fields: Record<string, FieldSpec>;
  /** Multipart file fields: the first file goes to `field`, further files are appended to `extra`. */
  uploads?: { field: string; extra?: string }[];
  /** Runs as a background job of this kind (202 + job). */
  job?: "db-sync";
  /** Checks run before the op (or job) starts. */
  validate?(input: Record<string, any>): void;
  run(ctx: OpContext, input: Record<string, any>): Promise<unknown>;
};

const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_TEXT = 64 * 1024;

function coerce(name: string, type: FieldType, value: unknown, fromQuery: boolean): unknown {
  const fail = (message: string) => new HttpError("bad_request", `Field "${name}" ${message}.`);
  switch (type) {
    case "id": {
      const text = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value;
      if (typeof text !== "string" || !ID_PATTERN.test(text)) throw fail("must be an id ([A-Za-z0-9_-])");
      return text;
    }
    case "text":
      if (typeof value !== "string") throw fail("must be a string");
      if (value.length > MAX_TEXT) throw fail(`must be at most ${MAX_TEXT} characters`);
      return value;
    case "bool":
      if (typeof value === "boolean") return value;
      if (fromQuery && typeof value === "string") {
        const lowered = value.toLowerCase();
        if (lowered === "" || lowered === "1" || lowered === "true") return true;
        if (lowered === "0" || lowered === "false") return false;
      }
      throw fail("must be a boolean");
    case "int": {
      const text = typeof value === "number" ? String(value) : value;
      if (typeof text !== "string" || !/^\d{1,12}$/.test(text.trim())) throw fail("must be a non-negative integer");
      return text.trim();
    }
    case "list":
    case "ids": {
      let items: unknown[];
      if (Array.isArray(value)) items = value;
      else if (typeof value === "string") items = fromQuery ? value.split(",") : [value];
      else if (typeof value === "number") items = [String(value)];
      else throw fail("must be an array of strings");
      const out = items.map((item) => (typeof item === "number" ? String(item) : item));
      if (out.length > 100) throw fail("must have at most 100 items");
      for (const item of out) {
        if (typeof item !== "string") throw fail("must be an array of strings");
        if (type === "ids" && !ID_PATTERN.test(item)) throw fail("must contain ids ([A-Za-z0-9_-])");
        if (item.length > 4096) throw fail("has an item that is too long");
      }
      return out;
    }
    case "json":
      if (typeof value === "string") return value;
      if (value && typeof value === "object") return JSON.stringify(value);
      throw fail("must be a JSON object");
  }
}

/** Validates request fields against the route: unknown fields and missing required fields are 400. */
export function parseInput(
  route: RouteDef,
  raw: Record<string, unknown>,
  fromQuery: boolean,
): Record<string, unknown> {
  const input: Record<string, unknown> = {};
  for (const key of Object.keys(raw)) {
    if (!(key in route.fields)) {
      throw new HttpError("bad_request", `Unknown field "${key}".`);
    }
  }
  for (const [name, spec] of Object.entries(route.fields)) {
    const required = spec.endsWith("!");
    const type = (required ? spec.slice(0, -1) : spec) as FieldType;
    let value = raw[name];
    // multipart fields arrive as strings; a repeated field arrives as an array
    if (!fromQuery && Array.isArray(value) && type !== "list" && type !== "ids") {
      throw new HttpError("bad_request", `Field "${name}" must not repeat.`);
    }
    if (value === undefined || value === null) {
      if (required) throw new HttpError("bad_request", `Field "${name}" is required.`);
      continue;
    }
    if (fromQuery && Array.isArray(value) && type !== "list" && type !== "ids") value = value[value.length - 1];
    if (!fromQuery && typeof value === "string" && type === "bool") {
      // multipart form fields are strings
      value = value === "true" || value === "1" ? true : value === "false" || value === "0" ? false : value;
    }
    input[name] = coerce(name, type, value, fromQuery);
  }
  return input;
}

const R = (
  method: RouteDef["method"],
  path: string,
  lane: Lane,
  fields: RouteDef["fields"],
  run: RouteDef["run"],
  extra: Partial<Pick<RouteDef, "uploads" | "job" | "validate">> = {},
): RouteDef => ({ method, path, lane, fields, run, ...extra });

const MESSAGE_QUERY = {
  since: "text",
  from: "text",
  until: "text",
  to: "text",
  limit: "int",
  all: "bool",
  oldestFirst: "bool",
} as const satisfies Record<string, FieldSpec>;

const contactRoutes = (prefix: "contact" | "friend"): RouteDef[] => {
  const scope: db.ContactScope = prefix === "friend" ? { relationship: "friend" } : {};
  return [
    R("GET", `/db/${prefix}/list`, "local", {}, (ctx) => db.dbContactList(ctx, scope)),
    R("GET", `/db/${prefix}/find`, "local", { query: "text!" }, (ctx, i) => db.dbContactFind(ctx, scope, i as any)),
    R("GET", `/db/${prefix}/info`, "local", { userId: "id!" }, (ctx, i) => db.dbContactInfo(ctx, scope, i as any)),
    R("GET", `/db/${prefix}/messages`, "local", { userId: "id!", ...MESSAGE_QUERY }, (ctx, i) =>
      db.dbContactMessages(ctx, scope, i as any),
    ),
  ];
};

/** `db sync` (= all) and `db sync <mode>`: background jobs, one per profile at a time. */
function dbSyncRoutes(): RouteDef[] {
  const fieldsByMode: Record<db.DbSyncMode, RouteDef["fields"]> = {
    all: { count: "int" },
    groups: {},
    friends: {},
    chats: { count: "int" },
    group: { groupId: "id!" },
    chat: { chatId: "id!", count: "int" },
  };
  const route = (path: string, mode: db.DbSyncMode): RouteDef =>
    R("POST", path, "local", fieldsByMode[mode], (ctx, i) => db.dbSync(ctx, { mode, ...i }), { job: "db-sync" });
  return [route("/db/sync", "all"), ...db.DB_SYNC_MODES.map((mode) => route(`/db/sync/${mode}`, mode))];
}

const MEDIA = [{ field: "file", extra: "url" }];

export const ROUTES: RouteDef[] = [
  // auth (auth login is a job, handled by the server; login-cred is not exposed)
  R("GET", "/auth/status", "read", {}, (ctx) => auth.authStatus(ctx)),
  R("POST", "/auth/cache-refresh", "write", {}, (ctx) => auth.authCacheRefresh(ctx)),
  R("GET", "/auth/cache-info", "local", {}, (ctx) => auth.authCacheInfo(ctx)),
  R("POST", "/auth/cache-clear", "local", {}, (ctx) => auth.authCacheClear(ctx)),

  // db (disable, reset and enable --path are not exposed)
  R("POST", "/db/enable", "local", {}, (ctx) => db.dbEnable(ctx, {})),
  R("GET", "/db/status", "local", {}, (ctx) => db.dbStatus(ctx)),
  R("GET", "/db/me/info", "local", {}, (ctx) => db.dbMeInfo(ctx)),
  R("GET", "/db/me/id", "local", {}, (ctx) => db.dbMeId(ctx)),
  R("GET", "/db/group/list", "local", {}, (ctx) => db.dbGroupList(ctx)),
  R("GET", "/db/group/info", "local", { groupId: "id!" }, (ctx, i) => db.dbGroupInfo(ctx, i as any)),
  R("GET", "/db/group/members", "local", { groupId: "id!" }, (ctx, i) => db.dbGroupMembers(ctx, i as any)),
  R("GET", "/db/group/messages", "local", { groupId: "id!", ...MESSAGE_QUERY }, (ctx, i) =>
    db.dbGroupMessages(ctx, i as any),
  ),
  ...contactRoutes("contact"),
  ...contactRoutes("friend"),
  R("GET", "/db/chat/list", "local", {}, (ctx) => db.dbChatList(ctx)),
  R("GET", "/db/chat/info", "local", { chatId: "id!", group: "bool" }, (ctx, i) => db.dbChatInfo(ctx, i as any)),
  R("GET", "/db/chat/messages", "local", { chatId: "id!", group: "bool", ...MESSAGE_QUERY }, (ctx, i) =>
    db.dbChatMessages(ctx, i as any),
  ),
  R("GET", "/db/message/get", "local", { id: "id!" }, (ctx, i) => db.dbMessageGet(ctx, i as any)),
  ...dbSyncRoutes(),

  // msg
  R(
    "POST",
    "/msg/send",
    "write",
    { threadId: "id!", message: "text!", group: "bool", raw: "bool", replyId: "id", replyMessage: "json" },
    (ctx, i) => msg.msgSend(ctx, i as any),
  ),
  R(
    "POST",
    "/msg/image",
    "write",
    { threadId: "id!", file: "text", url: "list", message: "text", group: "bool" },
    (ctx, i) => msg.msgImage(ctx, i as any),
    { uploads: MEDIA },
  ),
  R(
    "POST",
    "/msg/video",
    "write",
    { threadId: "id!", file: "text", url: "list", message: "text", thumbnail: "text", group: "bool" },
    (ctx, i) => msg.msgVideo(ctx, i as any),
    { uploads: [...MEDIA, { field: "thumbnail" }] },
  ),
  R(
    "POST",
    "/msg/voice",
    "write",
    { threadId: "id!", file: "text", url: "list", group: "bool" },
    (ctx, i) => msg.msgVoice(ctx, i as any),
    { uploads: MEDIA },
  ),
  R(
    "POST",
    "/msg/upload",
    "write",
    { threadId: "id!", file: "text", url: "list", message: "text", group: "bool" },
    (ctx, i) => msg.msgUpload(ctx, i as any),
    { uploads: MEDIA },
  ),
  R("POST", "/msg/sticker", "write", { threadId: "id!", stickerId: "id!", group: "bool" }, (ctx, i) =>
    msg.msgSticker(ctx, i as any),
  ),
  R("POST", "/msg/link", "write", { threadId: "id!", url: "text!", group: "bool" }, (ctx, i) =>
    msg.msgLink(ctx, i as any),
  ),
  R("POST", "/msg/card", "write", { threadId: "id!", contactId: "id!", group: "bool" }, (ctx, i) =>
    msg.msgCard(ctx, i as any),
  ),
  R(
    "POST",
    "/msg/react",
    "write",
    { msgId: "id!", cliMsgId: "id!", threadId: "id!", reaction: "text!", group: "bool" },
    (ctx, i) => msg.msgReact(ctx, i as any),
  ),
  R("POST", "/msg/typing", "write", { threadId: "id!", group: "bool" }, (ctx, i) => msg.msgTyping(ctx, i as any)),
  R("POST", "/msg/forward", "write", { message: "text!", targets: "ids!", group: "bool" }, (ctx, i) =>
    msg.msgForward(ctx, i as any),
  ),
  R(
    "POST",
    "/msg/delete",
    "write",
    { msgId: "id!", cliMsgId: "id!", uidFrom: "id!", threadId: "id!", group: "bool", onlyMe: "bool" },
    (ctx, i) => msg.msgDelete(ctx, i as any),
  ),
  R("POST", "/msg/undo", "write", { msgId: "id!", cliMsgId: "id!", threadId: "id!", group: "bool" }, (ctx, i) =>
    msg.msgUndo(ctx, i as any),
  ),
  R(
    "POST",
    "/msg/edit",
    "write",
    { msgId: "id!", cliMsgId: "id!", threadId: "id!", message: "text!", group: "bool" },
    (ctx, i) => msg.msgEdit(ctx, i as any),
  ),
  R(
    "GET",
    "/msg/recent",
    "read",
    { threadId: "id!", group: "bool", count: "int", source: "text" },
    (ctx, i) => msg.msgRecent(ctx, i as any),
  ),
  // ts is a Unix time in ms (13 digits): checked by the op, not by the "int" field type
  R("GET", "/msg/since", "read", { ts: "text!", maxPages: "int" }, (ctx, i) => msg.msgSince(ctx, i as any), {
    validate: (i) => void msg.validateMsgSinceInput(i as any),
  }),
  R("POST", "/msg/pin", "write", { threadId: "id!", group: "bool" }, (ctx, i) =>
    msg.msgPin(ctx, { ...(i as any), pinned: true }),
  ),
  R("POST", "/msg/unpin", "write", { threadId: "id!", group: "bool" }, (ctx, i) =>
    msg.msgPin(ctx, { ...(i as any), pinned: false }),
  ),
  R("GET", "/msg/list-pins", "read", {}, (ctx) => msg.msgListPins(ctx)),
  R("GET", "/msg/member-info", "read", { userId: "id!" }, (ctx, i) => msg.msgMemberInfo(ctx, i as any)),

  // group
  R("GET", "/group/list", "read", {}, (ctx) => group.groupList(ctx)),
  R("GET", "/group/info", "read", { groupId: "id!" }, (ctx, i) => group.groupInfo(ctx, i as any)),
  R("GET", "/group/members", "read", { groupId: "id!" }, (ctx, i) => group.groupMembers(ctx, i as any)),
  R("POST", "/group/create", "write", { name: "text!", members: "ids!" }, (ctx, i) => group.groupCreate(ctx, i as any)),
  R(
    "POST",
    "/group/poll/create",
    "write",
    {
      groupId: "id!",
      question: "text!",
      option: "list!",
      multi: "bool",
      allowAddOption: "bool",
      hideVotePreview: "bool",
      anonymous: "bool",
      expireMs: "int",
    },
    (ctx, i) => group.groupPollCreate(ctx, i as any),
  ),
  R("GET", "/group/poll/detail", "read", { pollId: "id!" }, (ctx, i) => group.groupPollDetail(ctx, i as any)),
  R("POST", "/group/poll/vote", "write", { pollId: "id!", option: "ids!" }, (ctx, i) => group.groupPollVote(ctx, i as any)),
  R("POST", "/group/poll/lock", "write", { pollId: "id!" }, (ctx, i) => group.groupPollLock(ctx, i as any)),
  R("POST", "/group/poll/share", "write", { pollId: "id!" }, (ctx, i) => group.groupPollShare(ctx, i as any)),
  R("POST", "/group/rename", "write", { groupId: "id!", name: "text!" }, (ctx, i) => group.groupRename(ctx, i as any)),
  R("POST", "/group/avatar", "write", { groupId: "id!", file: "text!" }, (ctx, i) => group.groupAvatar(ctx, i as any), {
    uploads: [{ field: "file" }],
  }),
  R(
    "POST",
    "/group/settings",
    "write",
    { groupId: "id!", lockName: "bool", unlockName: "bool", signAdmin: "bool", noSignAdmin: "bool" },
    (ctx, i) => group.groupSettings(ctx, i as any),
  ),
  R("POST", "/group/add", "write", { groupId: "id!", userIds: "ids!" }, (ctx, i) => group.groupAddMembers(ctx, i as any)),
  R("POST", "/group/remove", "write", { groupId: "id!", userIds: "ids!" }, (ctx, i) =>
    group.groupRemoveMembers(ctx, i as any),
  ),
  R("POST", "/group/add-deputy", "write", { groupId: "id!", userId: "id!" }, (ctx, i) => group.groupAddDeputy(ctx, i as any)),
  R("POST", "/group/remove-deputy", "write", { groupId: "id!", userId: "id!" }, (ctx, i) =>
    group.groupRemoveDeputy(ctx, i as any),
  ),
  R("POST", "/group/transfer", "write", { groupId: "id!", newOwnerId: "id!" }, (ctx, i) => group.groupTransfer(ctx, i as any)),
  R("POST", "/group/block", "write", { groupId: "id!", userId: "id!" }, (ctx, i) => group.groupBlock(ctx, i as any)),
  R("POST", "/group/unblock", "write", { groupId: "id!", userId: "id!" }, (ctx, i) => group.groupUnblock(ctx, i as any)),
  R("GET", "/group/blocked", "read", { groupId: "id!" }, (ctx, i) => group.groupBlocked(ctx, i as any)),
  R("POST", "/group/enable-link", "write", { groupId: "id!" }, (ctx, i) => group.groupEnableLink(ctx, i as any)),
  R("POST", "/group/disable-link", "write", { groupId: "id!" }, (ctx, i) => group.groupDisableLink(ctx, i as any)),
  R("GET", "/group/link-detail", "read", { groupId: "id!" }, (ctx, i) => group.groupLinkDetail(ctx, i as any)),
  R("POST", "/group/join-link", "write", { linkId: "text!" }, (ctx, i) => group.groupJoinLink(ctx, i as any)),
  R("GET", "/group/pending", "read", { groupId: "id!" }, (ctx, i) => group.groupPending(ctx, i as any)),
  R("POST", "/group/review", "write", { groupId: "id!", userId: "id!", action: "text!" }, (ctx, i) =>
    group.groupReview(ctx, i as any),
  ),
  R("POST", "/group/leave", "write", { groupId: "id!" }, (ctx, i) => group.groupLeave(ctx, i as any)),
  R("POST", "/group/disperse", "write", { groupId: "id!" }, (ctx, i) => group.groupDisperse(ctx, i as any)),

  // friend
  R("GET", "/friend/list", "read", {}, (ctx) => friend.friendList(ctx)),
  R("GET", "/friend/find", "read", { query: "text!" }, async (ctx, i) => (await friend.friendFind(ctx, i as any)).rows),
  R("GET", "/friend/online", "read", {}, (ctx) => friend.friendOnline(ctx)),
  R("GET", "/friend/recommendations", "read", {}, (ctx) => friend.friendRecommendations(ctx)),
  R("POST", "/friend/add", "write", { userId: "id!", message: "text" }, (ctx, i) =>
    friend.friendAdd(ctx, { userId: i.userId, message: i.message ?? "Hello!" }),
  ),
  R("POST", "/friend/accept", "write", { userId: "id!" }, (ctx, i) => friend.friendAccept(ctx, i as any)),
  R("POST", "/friend/reject", "write", { userId: "id!" }, (ctx, i) => friend.friendReject(ctx, i as any)),
  R("POST", "/friend/cancel", "write", { userId: "id!" }, (ctx, i) => friend.friendCancel(ctx, i as any)),
  R("GET", "/friend/sent", "read", {}, (ctx) => friend.friendSent(ctx)),
  R("GET", "/friend/request-status", "read", { userId: "id!" }, (ctx, i) => friend.friendRequestStatus(ctx, i as any)),
  R("POST", "/friend/remove", "write", { userId: "id!" }, (ctx, i) => friend.friendRemove(ctx, i as any)),
  R("POST", "/friend/alias", "write", { userId: "id!", alias: "text!" }, (ctx, i) => friend.friendAlias(ctx, i as any)),
  R("POST", "/friend/remove-alias", "write", { userId: "id!" }, (ctx, i) => friend.friendRemoveAlias(ctx, i as any)),
  R("GET", "/friend/aliases", "read", {}, (ctx) => friend.friendAliases(ctx)),
  R("POST", "/friend/block", "write", { userId: "id!" }, (ctx, i) => friend.friendBlock(ctx, { userId: i.userId, blocked: true })),
  R("POST", "/friend/unblock", "write", { userId: "id!" }, (ctx, i) =>
    friend.friendBlock(ctx, { userId: i.userId, blocked: false }),
  ),
  R("POST", "/friend/block-feed", "write", { userId: "id!" }, (ctx, i) =>
    friend.friendBlockFeed(ctx, { userId: i.userId, blocked: true }),
  ),
  R("POST", "/friend/unblock-feed", "write", { userId: "id!" }, (ctx, i) =>
    friend.friendBlockFeed(ctx, { userId: i.userId, blocked: false }),
  ),
  R("GET", "/friend/boards", "read", { conversationId: "id!" }, (ctx, i) => friend.friendBoards(ctx, i as any)),

  // sticker
  R("GET", "/sticker/search", "read", { keyword: "text!", limit: "int" }, (ctx, i) => sticker.stickerSearch(ctx, i as any)),
  R("GET", "/sticker/detail", "read", { stickerIds: "ids!" }, (ctx, i) => sticker.stickerDetail(ctx, i as any)),

  // me
  R("GET", "/me/info", "read", {}, (ctx) => me.meInfo(ctx)),
  R("GET", "/me/id", "read", {}, (ctx) => me.meId(ctx)),
  R("POST", "/me/update", "write", { name: "text", gender: "text", birthday: "text" }, (ctx, i) => me.meUpdate(ctx, i as any)),
  R("POST", "/me/avatar", "write", { file: "text!" }, (ctx, i) => me.meAvatar(ctx, i as any), {
    uploads: [{ field: "file" }],
  }),
  R("GET", "/me/avatars", "read", {}, (ctx) => me.meAvatars(ctx)),
  R("POST", "/me/delete-avatar", "write", { id: "id!" }, (ctx, i) => me.meDeleteAvatar(ctx, i as any)),
  R("POST", "/me/reuse-avatar", "write", { id: "id!" }, (ctx, i) => me.meReuseAvatar(ctx, i as any)),
  R("POST", "/me/status", "write", { status: "text!" }, (ctx, i) => me.meStatus(ctx, i as any)),
  R("GET", "/me/last-online", "read", { userId: "id!" }, (ctx, i) => me.meLastOnline(ctx, i as any)),
];

const ROUTE_INDEX = new Map(ROUTES.map((route) => [route.path, route]));

export function findRoute(path: string): RouteDef | undefined {
  return ROUTE_INDEX.get(path);
}
