// Inbound sticker messages (msgType chat.sticker): Zalo sends only the sticker
// identity { id, catId, type }, never an image URL. listen resolves the image
// with api.getStickersDetail(id) so the regular media pipeline can cache it.
//
// Animated stickers have no animated WebP (stickerWebpUrl is null): Zalo serves a
// horizontal PNG sprite (stickerSpriteUrl) of totalFrames square frames, each shown
// for `duration` ms. For those, the sprite is cached instead of the static image and
// the message carries frames/frameMs so a client can play it.

export type InboundSticker = {
  id: number;
  catId?: number;
  type?: number;
  url?: string;
  spriteUrl?: string;
  frames?: number;
  frameMs?: number;
};

export type StickerImage = {
  /** Static image. */
  url: string;
  /** Sprite of `frames` frames side by side; only for animated stickers. */
  spriteUrl?: string;
  frames?: number;
  frameMs?: number;
};

export function isStickerMessageType(msgType: unknown): boolean {
  return typeof msgType === "string" && msgType.toLowerCase().includes("sticker");
}

function toInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "string" && /^\d{1,12}$/.test(value.trim())) return Number(value.trim());
  return undefined;
}

/** Reads { id, catId|cateId|cate_id, type } from the (parsed) message content. */
export function parseStickerContent(content: unknown): InboundSticker | null {
  if (!content || typeof content !== "object" || Array.isArray(content)) return null;
  const record = content as Record<string, unknown>;
  const id = toInt(record.id ?? record.stickerId ?? record.sticker_id);
  if (!id || id <= 0) return null;
  const sticker: InboundSticker = { id };
  const catId = toInt(record.catId ?? record.cateId ?? record.cate_id);
  if (catId !== undefined) sticker.catId = catId;
  const type = toInt(record.type);
  if (type !== undefined) sticker.type = type;
  return sticker;
}

function httpUrl(value: unknown): string | undefined {
  return typeof value === "string" && /^https?:\/\//i.test(value.trim()) ? value.trim() : undefined;
}

/** Prefers the animated WebP, then the static image. */
export function pickStickerImageUrl(detail: unknown): string | undefined {
  if (!detail || typeof detail !== "object") return undefined;
  const record = detail as Record<string, unknown>;
  return httpUrl(record.stickerWebpUrl) ?? httpUrl(record.stickerUrl);
}

const DEFAULT_FRAME_MS = 100;

/** Static image plus, for an animated sticker without animated WebP, its sprite. */
export function pickStickerImage(detail: unknown): StickerImage | undefined {
  const url = pickStickerImageUrl(detail);
  if (!url) return undefined;
  const record = detail as Record<string, unknown>;
  const frames = toInt(record.totalFrames) ?? 0;
  const spriteUrl = httpUrl(record.stickerSpriteUrl);
  if (httpUrl(record.stickerWebpUrl) || !spriteUrl || frames < 2) return { url };
  const duration = toInt(record.duration) ?? 0;
  return { url, spriteUrl, frames, frameMs: duration > 0 ? duration : DEFAULT_FRAME_MS };
}

/** The image listen should cache for a sticker: the sprite when animated. */
export function stickerMediaUrl(sticker: InboundSticker): string | undefined {
  return sticker.spriteUrl ?? sticker.url;
}

/** Memoizes sticker image lookups (sticker ids are global and immutable). */
export function createStickerUrlResolver(
  lookup: (id: number) => Promise<unknown[]>,
  maxEntries = 500,
): (id: number) => Promise<StickerImage | undefined> {
  const cache = new Map<number, Promise<StickerImage | undefined>>();
  return (id: number) => {
    const hit = cache.get(id);
    if (hit) return hit;
    const pending = lookup(id)
      .then((details) => {
        const detail = (details ?? []).find((d) => toInt((d as Record<string, unknown>)?.id) === id) ?? details?.[0];
        return pickStickerImage(detail);
      })
      .catch(() => {
        cache.delete(id); // retry on a later message
        return undefined;
      });
    if (cache.size >= maxEntries) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(id, pending);
    return pending;
  };
}

// `sticker search` / `sticker detail` output: what a client needs to show a
// sticker and send it back with `msg sticker <threadId> <id>`.
export type StickerSummary = {
  id: number;
  cateId?: number;
  type?: number;
  text?: string;
  /** Static image. */
  url: string;
  /** Animated stickers without animated WebP: sprite of `frames` frames. */
  spriteUrl?: string;
  frames?: number;
  frameMs?: number;
};

export function stickerSummary(detail: unknown): StickerSummary | null {
  if (!detail || typeof detail !== "object") return null;
  const record = detail as Record<string, unknown>;
  const id = toInt(record.id ?? record.sticker_id);
  const image = pickStickerImage(detail);
  if (!id || id <= 0 || !image) return null;
  const out: StickerSummary = { id, url: image.url };
  const cateId = toInt(record.cateId ?? record.catId ?? record.cate_id);
  if (cateId !== undefined) out.cateId = cateId;
  const type = toInt(record.type);
  if (type !== undefined) out.type = type;
  // text is often only the code "[^cateId.id^]": keep a real label only.
  const text = typeof record.text === "string" ? record.text.trim() : "";
  if (text && !/^\[\^[0-9.]+\^\]$/.test(text)) out.text = text;
  if (image.spriteUrl) {
    out.spriteUrl = image.spriteUrl;
    out.frames = image.frames;
    out.frameMs = image.frameMs;
  }
  return out;
}

/** Sticker ids of a search result (StickerBasic[] or ids), deduplicated, in order. */
export function stickerIdsOf(results: unknown): number[] {
  const ids: number[] = [];
  const seen = new Set<number>();
  for (const item of Array.isArray(results) ? results : []) {
    const id =
      item && typeof item === "object"
        ? toInt((item as Record<string, unknown>).sticker_id ?? (item as Record<string, unknown>).id)
        : toInt(item);
    if (id && id > 0 && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}
