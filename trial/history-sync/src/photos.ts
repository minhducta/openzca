/** Can old photos still be fetched? Only the status is read; no image is downloaded or kept. */
import type { History } from "./history.ts";

export const AGE_BANDS = ["under_7_days", "7_to_30_days"] as const;
export type AgeBand = (typeof AGE_BANDS)[number];
const PER_BAND = 15;
const LIMIT_MS = 15_000;
const DAY_MS = 24 * 3_600_000;

export type PhotoCounts = { band: AgeBand; known: number; tried: number; ok: number; gone: number; refused: number; other: number; failed: number };

/** Evenly spread over the band, so that its old end is tried too. */
const spread = <T>(list: readonly T[], count: number) =>
  list.length <= count ? [...list] : Array.from({ length: count }, (_, i) => list[Math.floor((i * list.length) / count)]!);

async function status(url: string, get: typeof fetch, signal: AbortSignal): Promise<number> {
  const ask = async (method: "HEAD" | "GET") => {
    // No cookies: a photo link is not part of the login, and it comes out of a message.
    const response = await get(url, { method, redirect: "manual", signal: AbortSignal.any([signal, AbortSignal.timeout(LIMIT_MS)]) });
    await response.body?.cancel();
    return response.status;
  };
  const head = await ask("HEAD");
  return head === 405 || head === 501 ? ask("GET") : head;
}

export async function checkPhotos(history: History, get: typeof fetch, signal: AbortSignal, now = Date.now()): Promise<PhotoCounts[]> {
  const photos = [...history.conversations.values()]
    .flatMap((c) => c.items)
    .filter((item) => item.photoUrl)
    .sort((a, b) => b.ts - a.ts);
  const results: PhotoCounts[] = [];
  for (const band of AGE_BANDS) {
    const inBand = photos.filter(({ ts }) => now - ts < 7 * DAY_MS === (band === "under_7_days"));
    const counts: PhotoCounts = { band, known: inBand.length, tried: 0, ok: 0, gone: 0, refused: 0, other: 0, failed: 0 };
    for (const { photoUrl } of spread(inBand, PER_BAND)) {
      if (signal.aborted) break;
      counts.tried++;
      const code = await status(photoUrl!, get, signal).catch(() => 0);
      if (code === 0) counts.failed++;
      else if (code >= 200 && code < 300) counts.ok++;
      else if (code === 404 || code === 410) counts.gone++;
      else if (code === 401 || code === 403) counts.refused++;
      else counts.other++;
    }
    results.push(counts);
  }
  return results;
}
