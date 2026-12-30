/**
 * The one-time key the phone offers when the box was ticked. The pin only reads it from live control events
 * (601/0). The public zalo-agent-cli (commit 0c45171d48fd20710e8ddd68986f397b3993dc52,
 * src/core/sync-v2/auto-sync.js:46-83 and 100-164, read, never run) finds it in the control queues, which a
 * client has to ask for (603/1, 603/0). Both ways are watched here, and which one worked is a result.
 */
export const KEY_SOURCES = ["601", "603_1", "603_0", "none"] as const;
export type KeySource = (typeof KEY_SOURCES)[number];

const OFFER = "transfer_after_login";
/** The phone asks again for an older key; zca-js and Zalo Web use the same limit. */
export const KEY_MAX_AGE_MS = 120_000;
/** `pc` 0 is an offer for a web session, 1 for the desktop app. */
const FOR_WEB = 0;

export type ControlFrame = { queue: string; body: Record<string, unknown> };
export type ControlChannel = {
  /** Every 601 and 603 frame, decoded. @returns stop listening */
  onControls(handler: (frame: ControlFrame) => void): () => void;
  /** Ask a control queue for its first page, or for the page after `lastId`. */
  pullControls(subCmd: 0 | 1, lastId: string | null): void;
};

export type KeyResult = {
  /** Never recorded. */
  key: string | null;
  record: {
    source: KeySource;
    pc: number | null;
    age_ms: number | null;
    waited_ms: number;
    /** An offer too old to use, or for the desktop app. */
    unusable_offers: number;
    pages: number;
  };
};

type Fields = Record<string, unknown>;

function readOffer(control: unknown): { key: string; pc: number | null; ts: number | null } | null {
  const content = (control as { content?: Fields } | null)?.content;
  if (content?.act !== OFFER) return null;
  let data: unknown = content.data;
  if (typeof data === "string") {
    try {
      data = JSON.parse(data);
    } catch {
      return null;
    }
  }
  const { temp_key: key, pc, ts } = (data ?? {}) as Fields;
  if (typeof key !== "string" || key === "") return null;
  const time = Number(content.ts ?? ts);
  return {
    key,
    pc: pc === null || pc === undefined ? null : Number(pc),
    ts: Number.isFinite(time) && time > 0 ? time : null,
  };
}

export function waitForKey(channel: ControlChannel, timeoutMs: number, signal: AbortSignal): Promise<KeyResult> {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    let unusable = 0;
    let pages = 0;
    const cursors = new Set<string>();

    const finish = (key: string | null, source: KeySource, pc: number | null, age: number | null) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", none);
      off();
      const record = { source, pc, age_ms: age, waited_ms: Date.now() - startedAt, unusable_offers: unusable, pages };
      resolve({ key, record });
    };
    const none = () => finish(null, "none", null, null);

    const off = channel.onControls(({ queue, body }) => {
      const source = queue === "601_0" ? "601" : queue === "603_1" || queue === "603_0" ? queue : null;
      if (!source) return;
      if (source !== "601") pages++;
      for (const control of Array.isArray(body.controls) ? body.controls : []) {
        const offer = readOffer(control);
        if (!offer) continue;
        const age = offer.ts === null ? null : Date.now() - offer.ts;
        if ((offer.pc !== null && offer.pc !== FOR_WEB) || (age !== null && Math.abs(age) > KEY_MAX_AGE_MS)) {
          unusable++;
          continue;
        }
        return finish(offer.key, source, offer.pc, age);
      }
      if (source === "601" || !Number(body.more)) return;
      // 50 controls a page; an account that keeps its queue has the offer at the end. A cursor is asked for once.
      const next = body.lastActionId === null || body.lastActionId === undefined ? "" : String(body.lastActionId);
      if (!next || cursors.has(`${source} ${next}`)) return;
      cursors.add(`${source} ${next}`);
      channel.pullControls(source === "603_1" ? 1 : 0, next);
    });
    const timer = setTimeout(none, timeoutMs);
    signal.addEventListener("abort", none);
    if (signal.aborted) return none();
    channel.pullControls(1, null);
    channel.pullControls(0, null);
  });
}
