// What the history preview says about an old message: ids, time, kind and a keyed hash. Never its text or a name.
import type { SyncProtoMessage } from "../../../vendor/zca-js/src/sync/proto.js";
import { hashText } from "./text.js";

export type HistoryChat = "direct" | "group";
export type HistoryMessageType =
  | "text" | "photo" | "sticker" | "file" | "voice" | "video" | "gif" | "link" | "location" | "deleted" | "other";

export type HistoryReference = {
  threadId: string;
  chat: HistoryChat;
  msgId: string | null;
  cliMsgId: string | null;
  /** Unix time in ms. */
  ts: number;
  /** "unknown": Zalo did not say who the sender is. */
  direction: "in" | "out" | "unknown";
  type: HistoryMessageType;
  recalled: boolean;
  /** Only for texts, see text.ts. */
  textHash: string | null;
  /** Only for photos. */
  photoUrl: string | null;
};

/** Before Zalo said which conversation and sender the protocol's ids stand for. */
export type RawReference = Omit<HistoryReference, "threadId" | "chat" | "direction"> & { sender: string };

/**
 * The phone's numeric types (not the `cliMsgType` of zca-js). From the public zalo-agent-cli, commit
 * 0c45171d48fd20710e8ddd68986f397b3993dc52, src/zalo/transfer-sync/message-types.js.
 */
const TYPES: Record<number, HistoryMessageType> = {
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

/** Zalo writes "no id" as 0, "0", an empty string or nothing. */
function realId(id: unknown): string | null {
  const text = id === null || id === undefined ? "" : String(id);
  return text === "" || text === "0" ? null : text;
}

function hrefOf(content: string): unknown {
  if (!content.startsWith("{")) return undefined;
  try {
    return (JSON.parse(content) as { href?: unknown }).href;
  } catch {
    return undefined;
  }
}

export function isHttpsUrl(value: unknown): value is string {
  return typeof value === "string" && URL.canParse(value) && new URL(value).protocol === "https:";
}

export function readMessage(message: SyncProtoMessage, key: Buffer): RawReference {
  const type = TYPES[message.msgType] ?? "other";
  const photoUrl = type === "photo" ? message.meta?.attachs[0]?.href || hrefOf(message.content) : null;
  return {
    msgId: realId(message.globalId),
    cliMsgId: realId(message.clientId),
    sender: message.senderId,
    ts: Number(message.timestamp),
    type,
    recalled: type === "deleted",
    textHash: type === "text" ? hashText(message.content, key) : null,
    photoUrl: isHttpsUrl(photoUrl) ? photoUrl : null,
  };
}

/** The phone sends a piece again now and then. Two different messages that only share a client id are both kept. */
export function dedupe(items: readonly RawReference[]): RawReference[] {
  const kept: RawReference[] = [];
  const byMsgId = new Map<string, RawReference>();
  const byCliMsgId = new Map<string, RawReference[]>();
  for (const item of items) {
    const sameClientId = (item.cliMsgId && byCliMsgId.get(item.cliMsgId)) || [];
    const known =
      (item.msgId && byMsgId.get(item.msgId)) ||
      sameClientId.find(
        (other) =>
          !(other.msgId && item.msgId) &&
          other.ts === item.ts &&
          other.sender === item.sender &&
          other.textHash === item.textHash,
      );
    if (known) {
      // One copy may carry the id the other lacks.
      if (!known.msgId && item.msgId) {
        known.msgId = item.msgId;
        byMsgId.set(item.msgId, known);
      }
      continue;
    }
    kept.push(item);
    if (item.msgId) byMsgId.set(item.msgId, item);
    if (item.cliMsgId) {
      sameClientId.push(item);
      byCliMsgId.set(item.cliMsgId, sameClientId);
    }
  }
  return kept;
}
