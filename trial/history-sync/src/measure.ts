/** The numbers of part B and the pass criteria, which were fixed before the trial. Counts only. */
import {
  CHATS,
  DIRECTIONS,
  MESSAGE_TYPES,
  pushTo,
  type Chat,
  type Direction,
  type History,
  type Item,
  type MessageType,
  type Reference,
  type SyncedConversation,
  type SyncedItem,
} from "./history.ts";

/** Below this many comparable messages the answer is "inconclusive". */
export const MIN_COMPARABLE = 100;
export const MIN_MATCHED = 0.99;
export const CONVERSATIONS_TO_CHECK = 3;
/** A message this close to the listing may have been missed for honest reasons. */
const EDGE_MS = 5_000;
/** The two sides may note the time of one message a little apart. */
const SAME_TIME_MS = 5_000;

type Cell = { direction: Direction; chat: Chat; type: MessageType };
const cellKey = (c: Cell) => DIRECTIONS.indexOf(c.direction) * 1_000 + CHATS.indexOf(c.chat) * 100 + MESSAGE_TYPES.indexOf(c.type);

function cells<T extends object>(empty: () => T) {
  const all = new Map<number, Cell & T>();
  return {
    of({ direction, type }: Item, chat: Chat) {
      const cell = { direction, chat, type };
      const key = cellKey(cell);
      if (!all.has(key)) all.set(key, { ...cell, ...empty() });
      return all.get(key)!;
    },
    list: () => [...all].sort(([a], [b]) => a - b).map(([, cell]) => cell),
  };
}

function countBy<T>(list: readonly T[], key: (item: T) => string | null) {
  const counts = new Map<string, number>();
  for (const item of list) {
    const k = key(item);
    if (k !== null) counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  return counts;
}

export function describeHistory(history: History) {
  const table = cells(() => ({ messages: 0, msg_id_zero: 0, cli_msg_id_missing: 0, cli_msg_id_repeated: 0, sender_null: 0 }));
  let messages = 0;
  let unresolved = 0;
  for (const { items, chat, threadId } of history.conversations.values()) {
    if (threadId === null) unresolved++;
    const clientIds = countBy(items, (item) => item.cliMsgId);
    for (const item of items) {
      const cell = table.of(item, chat);
      messages++;
      cell.messages++;
      if (!item.msgId) cell.msg_id_zero++;
      if (!item.cliMsgId) cell.cli_msg_id_missing++;
      else if (clientIds.get(item.cliMsgId)! > 1) cell.cli_msg_id_repeated++;
      if (item.senderMissing) cell.sender_null++;
    }
  }
  const errors = [...countBy(history.errors, (e) => String(e.code))].map(([code, count]) => ({ code: Number(code), count }));
  return { conversations: history.conversations.size, threads_unresolved: unresolved, messages, cells: table.list(), errors };
}

const COUNTS = () => ({
  comparable: 0,
  /** Matched by `msgId`, or else by a `cliMsgId` that is unique on both sides. The pass criterion counts these. */
  matched: 0,
  by_msg_id: 0,
  by_cli_msg_id: 0,
  by_time_and_hash: 0,
  /** Same id, other content: a sign of wrong decoding. */
  content_differs: 0,
  not_found: 0,
});
export type MatchCounts = ReturnType<typeof COUNTS>;

export type Comparison = MatchCounts & {
  references: number;
  /** Not comparable, by reason. */
  out_of_range: number;
  recalled: number;
  failed_piece: number;
  /** Comparable, but the phone's list has no such conversation. */
  thread_missing: number;
  cells: (Cell & MatchCounts)[];
};

/** One message seen live and in `old_messages` counts once. */
export function uniqueReferences(references: readonly Reference[]): Reference[] {
  const seen = new Set<string>();
  return references.filter((ref) => {
    const key = `${ref.threadId} ${ref.msgId ?? `c${ref.cliMsgId} ${ref.ts}`}`;
    return !seen.has(key) && Boolean(seen.add(key));
  });
}

function indexConversation(conversation: SyncedConversation, references: readonly Reference[]) {
  const byId = new Map<string, SyncedItem>();
  const byClient = new Map<string, SyncedItem>();
  const byHash = new Map<string, SyncedItem[]>();
  for (const item of conversation.items) {
    if (item.msgId) byId.set(item.msgId, item);
    if (item.cliMsgId) byClient.set(item.cliMsgId, item);
    if (item.hash) pushTo(byHash, item.hash, item);
  }
  const here = countBy(conversation.items, (item) => item.cliMsgId);
  const there = countBy(references, (ref) => ref.cliMsgId);
  return {
    byId,
    byHash,
    /** A `cliMsgId` is only evidence when nothing else in the conversation has it, on either side. */
    uniqueClient: (id: string | null) => (id && here.get(id) === 1 && there.get(id) === 1 ? byClient.get(id) : undefined),
  };
}

/** Is every message that both sources should hold in the phone's history, and by which key? */
export function compare(history: History, all: readonly Reference[], recalled: ReadonlySet<string>): Comparison {
  const references = uniqueReferences(all);
  const table = cells(COUNTS);
  const result = { ...COUNTS(), references: references.length, out_of_range: 0, recalled: 0, failed_piece: 0, thread_missing: 0 };

  const failed = new Set(history.errors.map((e) => e.partition));
  const threads = new Map<string, SyncedConversation>();
  const failedThreads = new Set<string>();
  for (const conversation of history.conversations.values()) {
    if (conversation.threadId === null) continue;
    threads.set(conversation.threadId, conversation);
    if (failed.has(conversation.partition)) failedThreads.add(conversation.threadId);
  }
  const perThread = Map.groupBy(references, (ref) => ref.threadId);

  for (const [threadId, refs] of perThread) {
    const conversation = threads.get(threadId);
    const index = conversation && indexConversation(conversation, refs);
    for (const ref of refs) {
      if (ref.ts < history.from || ref.ts > history.listedAt - EDGE_MS) {
        result.out_of_range++;
        continue;
      }
      if (ref.msgId && recalled.has(ref.msgId)) {
        result.recalled++;
        continue;
      }
      if (failedThreads.has(threadId)) {
        result.failed_piece++;
        continue;
      }
      const targets = [result, table.of(ref, ref.chat)];
      const count = (field: keyof MatchCounts) => targets.forEach((t) => t[field]++);
      count("comparable");
      if (!index) {
        result.thread_missing++;
        count("not_found");
        continue;
      }
      const sameId = ref.msgId ? index.byId.get(ref.msgId) : undefined;
      const sameClient = index.uniqueClient(ref.cliMsgId);
      const sameContent = ref.hash
        ? index.byHash
            .get(ref.hash)
            ?.find((i) => Math.abs(i.ts - ref.ts) <= SAME_TIME_MS && (i.direction === ref.direction || i.direction === "unknown"))
        : undefined;
      if (sameId) count("by_msg_id");
      if (sameClient) count("by_cli_msg_id");
      if (sameContent) count("by_time_and_hash");
      const match = sameId ?? sameClient;
      if (match) count("matched");
      if (match && match.type === "text" && ref.type === "text" && match.hash !== ref.hash) count("content_differs");
      if (!match && !sameContent) count("not_found");
    }
  }
  return { ...result, cells: table.list() };
}

/** Messages of `old_messages` that should have arrived live while the listener ran, and did not. */
export function missedLive(
  live: readonly Reference[],
  old: readonly Reference[],
  window: { from: number; to: number },
): { expected: number; missed: number } {
  const seen = new Set(live.map((ref) => ref.msgId));
  const expected = uniqueReferences(old).filter((r) => r.msgId && r.ts >= window.from + EDGE_MS && r.ts <= window.to - EDGE_MS);
  return { expected: expected.length, missed: expected.filter((ref) => !seen.has(ref.msgId)).length };
}

export const ANSWERS = ["pass", "fail", "inconclusive"] as const;
export type Answer = (typeof ANSWERS)[number];

export type Evidence = {
  /** Messages the phone sent, in B1 or B4. */
  messages: number;
  conversations: number;
  threadsUnresolved: number;
  /** What the user pressed for each conversation shown. */
  checks: readonly ("match" | "mismatch")[];
  comparison: Pick<Comparison, "comparable" | "matched"> | null;
  listener: { drops: number; ended: boolean; expected: number; missed: number } | null;
  /** "V2 does not answer": two attempts without an answer and none with one. */
  v2Silent: boolean;
};

export type Verdict = { history: Answer; ids: Answer; threads: Answer; listener: Answer; overall: Answer };

export function judge(evidence: Evidence): Verdict {
  const { checks, comparison, listener } = evidence;

  let history: Answer = "inconclusive";
  if (evidence.v2Silent || checks.includes("mismatch")) history = "fail";
  else if (evidence.messages > 0 && checks.length >= CONVERSATIONS_TO_CHECK) history = "pass";

  let ids: Answer = "inconclusive";
  if (comparison && comparison.comparable >= MIN_COMPARABLE) {
    ids = comparison.matched / comparison.comparable >= MIN_MATCHED ? "pass" : "fail";
  }

  let threads: Answer = "inconclusive";
  if (evidence.conversations > 0) threads = evidence.threadsUnresolved === 0 ? "pass" : "fail";

  let up: Answer = "inconclusive";
  if (listener?.ended) up = "fail";
  else if (listener && listener.drops === 0) up = "pass";
  // After a drop, "nothing lost" needs something to compare with.
  else if (listener && listener.expected > 0) up = listener.missed === 0 ? "pass" : "fail";

  const parts = [history, ids, threads, up];
  const overall: Answer = parts.includes("fail") ? "fail" : parts.includes("inconclusive") ? "inconclusive" : "pass";
  return { history, ids, threads, listener: up, overall };
}
