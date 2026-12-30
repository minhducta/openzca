/** Which conversations the user compares with the phone, and which numbers are shown: never any text. */
import type { Chat, History, SyncedConversation } from "./history.ts";
import { CONVERSATIONS_TO_CHECK } from "./measure.ts";

const DAY_MS = 24 * 3_600_000;
/** Vietnam has no summer time. */
const VN_OFFSET_MS = 7 * 3_600_000;
const EASY = { min: 2, max: 30 };

/** 0:00 in Vietnam, `days` days ago. */
export const startOfDay = (now: number, days: number) =>
  Math.floor((now + VN_OFFSET_MS) / DAY_MS) * DAY_MS - VN_OFFSET_MS - days * DAY_MS;
const dayOf = (ts: number) => new Date(ts + VN_OFFSET_MS).toISOString().slice(0, 10);

export type Shown = {
  name: string;
  chat: Chat;
  messages: number;
  /** `YYYY-MM-DD` */
  oldest: string;
  day: string;
  dayMessages: number;
};

export function summarize(conversation: SyncedConversation, name: string): Shown | null {
  // Recalled messages and system lines look different on the phone: they would only confuse the count.
  const items = conversation.items.filter((item) => item.type !== "deleted" && item.type !== "other");
  if (items.length === 0) return null;
  const days = new Map<string, number>();
  let oldest = Infinity;
  for (const { ts } of items) {
    days.set(dayOf(ts), (days.get(dayOf(ts)) ?? 0) + 1);
    oldest = Math.min(oldest, ts);
  }
  const newestFirst = [...days].sort(([a], [b]) => (a < b ? 1 : -1));
  // A day that is quick to count, and not the newest one, which may still be growing.
  const [day, dayMessages] =
    newestFirst.slice(1).find(([, n]) => n >= EASY.min && n <= EASY.max) ??
    newestFirst.find(([, n]) => n >= EASY.min && n <= EASY.max) ??
    newestFirst.reduce((best, entry) => (entry[1] < best[1] ? entry : best));
  return { name, chat: conversation.chat, messages: items.length, oldest: dayOf(oldest), day, dayMessages };
}

/** The busiest conversations, a group among them if there is one. */
export async function pickConversations(
  history: History,
  namesOf: (conversations: readonly SyncedConversation[]) => Promise<Map<string, string>>,
): Promise<Shown[]> {
  const failed = new Set(history.errors.map((e) => e.partition));
  const busiest = [...history.conversations.values()]
    .filter((c) => c.threadId && c.items.length > 0 && !failed.has(c.partition))
    .sort((a, b) => b.items.length - a.items.length);
  const candidates = [
    ...busiest.filter((c) => c.chat === "direct").slice(0, 10),
    ...busiest.filter((c) => c.chat === "group").slice(0, 5),
  ];
  const names = await namesOf(candidates);
  const shown = candidates.flatMap((c) => {
    const name = names.get(c.threadId!);
    return (name && summarize(c, name)) || [];
  });
  const direct = shown.filter((s) => s.chat === "direct");
  const groups = shown.filter((s) => s.chat === "group");
  return [...groups.slice(0, 1), ...direct, ...groups.slice(1)].slice(0, CONVERSATIONS_TO_CHECK);
}
