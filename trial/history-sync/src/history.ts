/**
 * Messages as the measurements need them: ids, time, kind and a keyed hash of the content. The text itself
 * is dropped as soon as a message is read, and all of this lives in memory only.
 */
import { createHmac, randomBytes } from "node:crypto";

export const MESSAGE_TYPES = ["text", "photo", "sticker", "file", "voice", "video", "gif", "link", "location", "deleted", "other"] as const;
export type MessageType = (typeof MESSAGE_TYPES)[number];
export const DIRECTIONS = ["in", "out", "unknown"] as const;
export type Direction = (typeof DIRECTIONS)[number];
export const CHATS = ["direct", "group"] as const;
export type Chat = (typeof CHATS)[number];

/**
 * The phone's numeric types. They are not the `cliMsgType` numbers of zca-js. Read (never run) in the public
 * zalo-agent-cli, commit 0c45171d48fd20710e8ddd68986f397b3993dc52, src/zalo/transfer-sync/message-types.js:21-47;
 * the live names come from lines 370-392 of the same file.
 */
const SYNCED_TYPES: Record<number, MessageType> = {
  0: "text",
  2: "photo",
  3: "photo",
  4: "photo",
  6: "voice",
  10: "sticker",
  12: "link",
  18: "location",
  19: "video",
  22: "file",
  23: "gif",
  36: "deleted",
};
const LIVE_TYPES: Record<string, MessageType> = {
  webchat: "text",
  "chat.photo": "photo",
  "chat.doodle": "photo",
  "chat.voice": "voice",
  "chat.sticker": "sticker",
  "chat.link": "link",
  "chat.recommended": "link",
  "chat.location.new": "location",
  "chat.video.msg": "video",
  "share.file": "file",
  "chat.gif": "gif",
  "chat.undo": "deleted",
  "chat.delete": "deleted",
};
export const syncedType = (type: number): MessageType => SYNCED_TYPES[type] ?? "other";
export const liveType = (type: unknown): MessageType =>
  typeof type === "string" && Object.hasOwn(LIVE_TYPES, type) ? LIVE_TYPES[type]! : "other";

/** Zalo writes "no id" as 0, "0", an empty string or nothing. */
export const realId = (id: unknown): string | null => {
  const text = id === null || id === undefined ? "" : String(id);
  return text === "" || text === "0" ? null : text;
};

export type Item = {
  msgId: string | null;
  cliMsgId: string | null;
  direction: Direction;
  ts: number;
  type: MessageType;
  /** null when there was nothing to hash */
  hash: string | null;
};
export type SyncedItem = Item & {
  /** Zalo could not tell who sent it: `uidFrom` is null in zca-js. */
  senderMissing: boolean;
  /** Only for photos: where the image is. */
  photoUrl: string | null;
};
/** A message that did not come from the phone's history: live, or from `old_messages`. */
export type Reference = Item & { threadId: string; chat: Chat };

export type SyncedConversation = {
  partition: string;
  threadId: string | null;
  chat: Chat;
  lastTs: number;
  items: SyncedItem[];
};
export type History = {
  /** What was asked for: messages from here… */
  from: number;
  /** …to the moment the phone listed its conversations. */
  listedAt: number;
  conversations: Map<string, SyncedConversation>;
  /** Pieces the phone failed to send. */
  errors: { partition: string; code: number }[];
};

type Fields = Record<string, unknown>;
const asObject = (value: unknown): Fields | null => {
  if (typeof value === "object" && value !== null) return value as Fields;
  if (typeof value !== "string" || !value.startsWith("{")) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === "object" && parsed !== null ? (parsed as Fields) : null;
  } catch {
    return null;
  }
};
const some = (value: unknown) => (value === null || value === undefined || value === "" || value === 0 ? null : String(value));

/** What two copies of one message have in common, however each side writes it. */
function contentKey(type: MessageType, content: unknown, attachment?: Fields): string | null {
  if (type === "text") return typeof content === "string" && content !== "" ? `t:${content.normalize("NFC").trim()}` : null;
  for (const source of [asObject(content), attachment ?? null]) {
    if (!source) continue;
    const params = asObject(source.params);
    const sticker = some(source.id) ?? some(params?.id);
    if (type === "sticker" && sticker) return `s:${sticker}`;
    const href = some(source.href);
    if (href) return `h:${href.split("?", 1)[0]}`;
  }
  return null;
}

/** The key is random and dies with the process: a hash says nothing to anyone else. */
export function createHasher(key: Buffer = randomBytes(32)) {
  return (text: string | null) => (text === null ? null : createHmac("sha256", key).update(text).digest("base64url"));
}
export type Hasher = ReturnType<typeof createHasher>;

const httpsUrl = (value: unknown) =>
  typeof value === "string" && URL.canParse(value) && new URL(value).protocol === "https:" ? value : null;

/** The fields of a decoded message that are read; see `SyncProtoMessage` of zca-js. */
export type PhoneMessage = {
  senderId: string;
  clientId: string;
  globalId: string;
  msgType: number;
  timestamp: number;
  content: string;
  meta?: { attachs: { href?: string; thumb?: string; params?: string; id?: number }[] };
};
/** Until the sender's id is resolved. */
export type RawItem = Omit<SyncedItem, "direction" | "senderMissing"> & { sender: string };

export function readPhoneMessage(message: PhoneMessage, hash: Hasher): RawItem {
  const type = syncedType(message.msgType);
  const attachment = message.meta?.attachs[0] as Fields | undefined;
  return {
    msgId: realId(message.globalId),
    cliMsgId: realId(message.clientId),
    sender: message.senderId,
    ts: message.timestamp,
    type,
    hash: hash(contentKey(type, message.content, attachment)),
    photoUrl: type === "photo" ? httpsUrl(attachment?.href ?? asObject(message.content)?.href) : null,
  };
}

/** A `UserMessage` or `GroupMessage` of zca-js. */
export type ZcaMessage = { threadId: string; isSelf: boolean; data: Fields };

/** @returns null for what is no message of its own: a recall, or an entry without a time. */
export function readReference(message: ZcaMessage, chat: Chat, hash: Hasher): Reference | null {
  const { data } = message;
  const type = liveType(data.msgType);
  const ts = Number(data.ts);
  if (type === "deleted" || recalledId(message) || !Number.isFinite(ts) || ts <= 0) return null;
  return {
    threadId: String(message.threadId),
    chat,
    msgId: realId(data.msgId),
    cliMsgId: realId(data.cliMsgId),
    direction: message.isSelf ? "out" : "in",
    ts,
    type,
    hash: hash(contentKey(type, data.content)),
  };
}

/** The id of the message a recall removes: neither side is asked to still hold it. */
export function recalledId(message: Pick<ZcaMessage, "data">): string | null {
  const content = asObject(message.data.content);
  return content && Object.hasOwn(content, "deleteMsg") ? (realId(content.globalMsgId) ?? "unknown") : null;
}

/** The phone sends a piece again now and then. Two different messages that only share an id are both kept. */
const sameMessage = (a: Item, b: Item) =>
  a.msgId !== null && b.msgId !== null
    ? a.msgId === b.msgId
    : a.cliMsgId !== null && a.cliMsgId === b.cliMsgId && a.ts === b.ts && a.hash === b.hash;

/** Append to a list in a map; copying the list each time would be quadratic for a word sent 10 000 times. */
export function pushTo<T>(map: Map<string, T[]>, key: string, value: T) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

export function addItems(target: SyncedItem[], added: readonly SyncedItem[]) {
  const byId = new Map<string, SyncedItem>();
  const byClient = new Map<string, SyncedItem[]>();
  const index = (item: SyncedItem) => {
    if (item.msgId) byId.set(item.msgId, item);
    if (item.cliMsgId) pushTo(byClient, item.cliMsgId, item);
  };
  target.forEach(index);
  for (const item of added) {
    const known =
      (item.msgId && byId.get(item.msgId)) ||
      (item.cliMsgId && byClient.get(item.cliMsgId)?.find((other) => sameMessage(other, item)));
    if (!known) {
      target.push(item);
      index(item);
    } else if (!known.msgId && item.msgId) {
      // The phone has learnt the id since the first time.
      known.msgId = item.msgId;
      byId.set(item.msgId, known);
    }
  }
}

/** The newer, shorter sync on top of the first one. */
export function mergeHistory(base: History, recent: History): History {
  const conversations = new Map([...base.conversations].map(([key, c]) => [key, { ...c, items: [...c.items] }]));
  for (const [key, added] of recent.conversations) {
    const known = conversations.get(key);
    if (!known) conversations.set(key, added);
    else {
      known.threadId ??= added.threadId;
      known.lastTs = Math.max(known.lastTs, added.lastTs);
      addItems(known.items, added.items);
    }
  }
  return {
    from: Math.min(base.from, recent.from),
    listedAt: recent.listedAt,
    conversations,
    errors: [...base.errors, ...recent.errors],
  };
}
