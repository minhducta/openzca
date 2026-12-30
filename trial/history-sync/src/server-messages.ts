/** What Zalo's servers still give this session (`old_messages`): the main sample to compare the phone's history with. */
import { readReference, recalledId, type Chat, type Hasher, type Reference, type ZcaMessage } from "./history.ts";
import type { Session } from "./session.ts";

const MAX_PAGES = 100;
const PAGE_LIMIT_MS = 12_000;

export const OLD_STOPS = ["reached_start", "end", "max_pages", "no_answer", "stopped"] as const;
export type OldStop = (typeof OLD_STOPS)[number];
export type OldMessages = {
  references: Reference[];
  recalled: Set<string>;
  pages: number;
  stops: Record<Chat, OldStop>;
};

const idOf = (message: ZcaMessage | undefined) => String(message?.data.msgId ?? "");

export async function fetchOldMessages(
  session: Pick<Session, "oldMessages">,
  options: { from: number; hash: Hasher; signal: AbortSignal; pageMs?: number },
): Promise<OldMessages> {
  const { from, hash, signal, pageMs = PAGE_LIMIT_MS } = options;
  const result: OldMessages = { references: [], recalled: new Set(), pages: 0, stops: { direct: "end", group: "end" } };

  const aborted = new Promise<null>((resolve) => signal.addEventListener("abort", () => resolve(null)));

  for (const chat of ["direct", "group"] as const) {
    const asked = new Set<string>();
    let cursor: string | null = null;
    result.stops[chat] = await (async (): Promise<OldStop> => {
      for (let pages = 0; pages < MAX_PAGES; pages++) {
        if (signal.aborted) return "stopped";
        const page: ZcaMessage[] | null = await Promise.race([session.oldMessages(chat, cursor, pageMs), aborted]);
        if (!page) return signal.aborted ? "stopped" : "no_answer";
        result.pages++;
        if (page.length === 0) return "end";
        let oldest: ZcaMessage = page[0]!;
        for (const message of page) {
          if (Number(message.data.ts) < Number(oldest.data.ts)) oldest = message;
          const recalled = recalledId(message);
          if (recalled) result.recalled.add(recalled);
          const reference = readReference(message, chat, hash);
          if (reference) result.references.push(reference);
        }
        if (Number(oldest.data.ts) < from) return "reached_start";
        // Which end of a page is the oldest is not certain, so the others are tried before giving up.
        const next: string | undefined = [oldest, page.at(-1), page[0]].map(idOf).find((id) => id && id !== "0" && !asked.has(id));
        if (!next) return "end";
        asked.add(next);
        cursor = next;
      }
      return "max_pages";
    })();
  }
  return result;
}
