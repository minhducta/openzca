// listen --raw line for a reaction (zca-js "reaction" event). Emitted only when
// OPENZCA_LISTEN_EMIT_REACTIONS=1: consumers that do not know kind "reaction"
// would otherwise read a line with threadId/senderId as an (empty) message.
//
// Zalo sends one event per tap: icon is the Zalo code (zca-js Reactions value,
// e.g. "/-heart"); an empty icon removes all reactions of that sender on the
// target messages. targets lists the reacted messages (gMsgID / cMsgID).

export type ReactionTarget = {
  msgId: string;
  cliMsgId?: string;
};

export type ReactionLine = {
  kind: "reaction";
  threadId: string;
  isGroup: boolean;
  isSelf: boolean;
  senderId: string;
  senderName?: string;
  toId?: string;
  icon: string;
  iconName?: string;
  rType?: number;
  msgId?: string;
  cliMsgId?: string;
  targets: ReactionTarget[];
  timestamp: number;
  metadata: {
    isGroup: boolean;
    chatType: "group" | "user";
    threadId: string;
    senderId: string;
    toId?: string;
  };
};

type ReactionLike = {
  threadId: string;
  isSelf: boolean;
  isGroup: boolean;
  data: {
    msgId?: unknown;
    cliMsgId?: unknown;
    uidFrom?: unknown;
    idTo?: unknown;
    dName?: unknown;
    ts?: unknown;
    content?: unknown;
  };
};

function idString(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return String(Math.trunc(value));
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "string" && value.trim() !== "") return value.trim();
  return undefined;
}

function toEpochMs(value: unknown): number {
  const n = typeof value === "string" ? Number(value) : typeof value === "number" ? value : NaN;
  if (!Number.isFinite(n) || n <= 0) return Date.now();
  return n < 1e12 ? Math.trunc(n * 1000) : Math.trunc(n);
}

/** Builds the raw line, or null when the event names no target message. */
export function reactionLine(
  reaction: ReactionLike,
  iconNames: Record<string, string> = {},
): ReactionLine | null {
  const data = reaction.data ?? {};
  const content =
    data.content && typeof data.content === "object" ? (data.content as Record<string, unknown>) : {};
  const targets: ReactionTarget[] = [];
  const rMsg = Array.isArray(content.rMsg) ? content.rMsg : [];
  for (const item of rMsg) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const msgId = idString(record.gMsgID);
    if (!msgId || msgId === "0") continue;
    const target: ReactionTarget = { msgId };
    const cliMsgId = idString(record.cMsgID);
    if (cliMsgId && cliMsgId !== "0") target.cliMsgId = cliMsgId;
    targets.push(target);
  }
  const threadId = idString(reaction.threadId);
  const senderId = idString(data.uidFrom);
  if (!threadId || !senderId || targets.length === 0) return null;
  const icon = typeof content.rIcon === "string" ? content.rIcon : "";
  const toId = idString(data.idTo);
  const rType = typeof content.rType === "number" ? content.rType : undefined;
  const line: ReactionLine = {
    kind: "reaction",
    threadId,
    isGroup: reaction.isGroup,
    isSelf: reaction.isSelf,
    senderId,
    senderName: typeof data.dName === "string" && data.dName.trim() ? data.dName.trim() : undefined,
    toId,
    icon,
    iconName: iconNames[icon],
    rType,
    msgId: idString(data.msgId),
    cliMsgId: idString(data.cliMsgId),
    targets,
    timestamp: toEpochMs(data.ts),
    metadata: {
      isGroup: reaction.isGroup,
      chatType: reaction.isGroup ? "group" : "user",
      threadId,
      senderId,
      toId,
    },
  };
  return line;
}

/** Inverts the zca-js Reactions enum: code → name (NONE for ""). */
export function reactionIconNames(reactions: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, code] of Object.entries(reactions)) {
    if (typeof code === "string" && !(code in out)) out[code] = name;
  }
  return out;
}
