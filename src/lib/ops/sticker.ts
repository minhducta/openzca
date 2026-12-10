// `sticker` commands.
import type { API } from "zca-js";
import { writeDebugLine } from "../debug-log.js";
import { stickerIdsOf, stickerSummary } from "../sticker.js";
import { badRequest, type OpContext } from "./context.js";

export type StickerSummaryOut = NonNullable<ReturnType<typeof stickerSummary>>;

export async function stickerSummaries(api: API, ids: number[]): Promise<StickerSummaryOut[]> {
  if (ids.length === 0) return [];
  const details = await api.getStickersDetail(ids);
  const byId = new Map<number, StickerSummaryOut>();
  for (const detail of details ?? []) {
    const summary = stickerSummary(detail);
    if (summary) byId.set(summary.id, summary);
  }
  return ids.map((id) => byId.get(id)).filter((s): s is StickerSummaryOut => Boolean(s));
}

export async function stickerSearch(
  ctx: OpContext,
  input: { keyword: string; limit?: string | number },
): Promise<StickerSummaryOut[]> {
  const limit = Math.min(100, Math.max(1, Number.parseInt(String(input.limit ?? "40"), 10) || 40));
  const text = input.keyword.trim();
  if (!text) throw badRequest("Keyword is required.");
  const api = await ctx.getApi();
  let ids: number[] = [];
  try {
    ids = stickerIdsOf(await api.searchSticker(text, limit));
  } catch (error) {
    writeDebugLine("sticker.search.fallback", { error: String(error) }, ctx.scope);
  }
  if (ids.length === 0) {
    ids = stickerIdsOf(await api.getStickers(text));
  }
  return stickerSummaries(api, ids.slice(0, limit));
}

export async function stickerDetail(ctx: OpContext, input: { stickerIds: string[] }): Promise<StickerSummaryOut[]> {
  const ids = stickerIdsOf(input.stickerIds).slice(0, 100);
  if (ids.length === 0) throw badRequest("At least one sticker id is required.");
  const api = await ctx.getApi();
  return stickerSummaries(api, ids);
}
