// Inbound message helpers for `listen`: media detection and caching, quote context, mentions.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { getProfileDir } from "./store.js";
import { isHttpUrl, normalizeMediaInput } from "./media.js";
import { writeDebugLine } from "./debug-log.js";
import type { DebugScope } from "./debug-log.js";

export function asObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

export function getStringCandidate(record: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
    if (typeof value === "number" && Number.isFinite(value)) {
      return String(value);
    }
  }
  return "";
}

export type InboundMediaKind = "image" | "video" | "audio" | "file";

export function normalizeMessageType(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.trim().toLowerCase();
}

export function looksLikeStructuredJsonString(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length < 2) return false;
  const first = trimmed[0];
  const last = trimmed[trimmed.length - 1];
  if (first === "{" && last === "}") return true;
  if (first === "[" && last === "]") return true;
  return false;
}

export function normalizeStructuredContent(value: unknown, depth = 0): unknown {
  if (depth > 5 || value === null || value === undefined) {
    return value;
  }

  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!looksLikeStructuredJsonString(trimmed)) {
      return value;
    }
    try {
      const parsed = JSON.parse(trimmed);
      return normalizeStructuredContent(parsed, depth + 1);
    } catch {
      return value;
    }
  }

  if (Array.isArray(value)) {
    return value.map((entry) => normalizeStructuredContent(entry, depth + 1));
  }

  const record = asObject(value);
  if (!record) {
    return value;
  }

  const normalized: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(record)) {
    normalized[key] = normalizeStructuredContent(nested, depth + 1);
  }
  return normalized;
}

export function detectInboundMediaKind(msgType: unknown, content: unknown): InboundMediaKind | null {
  const normalizedType = normalizeMessageType(msgType);

  if (
    normalizedType.includes("photo") ||
    normalizedType.includes("gif") ||
    normalizedType.includes("sticker")
  ) {
    return "image";
  }
  if (normalizedType.includes("video")) return "video";
  if (normalizedType.includes("voice") || normalizedType.includes("audio")) return "audio";
  if (normalizedType.includes("share.file")) return "file";
  if (normalizedType.includes("link") || normalizedType.includes("location")) return null;

  const record = asObject(content);
  if (!record) return null;

  if (getStringCandidate(record, ["voiceUrl", "m4aUrl", "audioUrl", "voice_url", "m4a_url", "audio_url"])) {
    return "audio";
  }
  if (getStringCandidate(record, ["videoUrl"])) return "video";
  if (
    getStringCandidate(record, [
      "hdUrl",
      "normalUrl",
      "thumbUrl",
      "thumb",
      "rawUrl",
      "oriUrl",
      "imageUrl",
    ])
  ) {
    return "image";
  }
  if (getStringCandidate(record, ["fileUrl", "fileName", "fileId", "href", "url"])) return "file";

  return null;
}

export function collectHttpUrls(value: unknown, sink: Set<string>, depth = 0): void {
  if (depth > 5 || sink.size >= 16) return;

  if (typeof value === "string") {
    const escapedNormalized = value.replace(/\\\//g, "/");
    const matches = escapedNormalized.match(/https?:\/\/[^\s"'<>`]+/gi) ?? [];
    for (const match of matches) {
      const cleaned = match.replace(/[)\],.;"'`]+$/g, "").trim();
      if (isHttpUrl(cleaned)) {
        sink.add(cleaned);
      }
      if (sink.size >= 16) {
        return;
      }
    }
    return;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      collectHttpUrls(item, sink, depth + 1);
      if (sink.size >= 16) return;
    }
    return;
  }

  const record = asObject(value);
  if (!record) return;
  for (const nested of Object.values(record)) {
    collectHttpUrls(nested, sink, depth + 1);
    if (sink.size >= 16) return;
  }
}

export function preferredMediaKeys(kind: InboundMediaKind): string[] {
  switch (kind) {
    case "image":
      return [
        "hdUrl",
        "normalUrl",
        "rawUrl",
        "oriUrl",
        "imageUrl",
        "photoUrl",
        "fileUrl",
        "thumbUrl",
        "thumb",
        "href",
        "url",
        "src",
      ];
    case "video":
      return [
        "videoUrl",
        "video_url",
        "mediaUrl",
        "streamUrl",
        "playUrl",
        "fileUrl",
        "rawUrl",
        "href",
        "url",
        "src",
      ];
    case "audio":
      return [
        "voiceUrl",
        "m4aUrl",
        "audioUrl",
        "voice_url",
        "m4a_url",
        "audio_url",
        "mediaUrl",
        "downloadUrl",
        "streamUrl",
        "playUrl",
        "fileUrl",
        "rawUrl",
        "href",
        "url",
        "src",
      ];
    case "file":
      return [
        "fileUrl",
        "downloadUrl",
        "rawUrl",
        "normalUrl",
        "oriUrl",
        "fileLink",
        "href",
        "url",
        "src",
      ];
  }
}

export function resolvePreferredMediaUrls(kind: InboundMediaKind, content: unknown): string[] {
  const ordered: string[] = [];
  const seen = new Set<string>();
  const push = (url: string) => {
    if (!seen.has(url)) {
      seen.add(url);
      ordered.push(url);
    }
  };

  const record = asObject(content);
  if (record) {
    for (const key of preferredMediaKeys(kind)) {
      if (!(key in record)) continue;
      const urls = new Set<string>();
      collectHttpUrls(record[key], urls);
      for (const url of urls) {
        push(url);
      }
    }
  }

  const collected = new Set<string>();
  collectHttpUrls(content, collected);
  for (const url of collected) {
    push(url);
  }
  return ordered;
}

export function mediaExtFromTypeOrUrl(
  mediaType: string | null,
  mediaUrl: string,
  kind: InboundMediaKind,
): string {
  const normalizedType = mediaType?.split(";")[0]?.trim().toLowerCase() ?? "";
  const byType: Record<string, string> = {
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "image/gif": ".gif",
    "image/heic": ".heic",
    "image/heif": ".heif",
    "video/mp4": ".mp4",
    "video/quicktime": ".mov",
    "video/webm": ".webm",
    "audio/mpeg": ".mp3",
    "audio/mp3": ".mp3",
    "audio/aac": ".aac",
    "audio/x-aac": ".aac",
    "audio/mp4": ".m4a",
    "audio/x-m4a": ".m4a",
    "audio/wav": ".wav",
    "audio/ogg": ".ogg",
    "audio/webm": ".webm",
    "application/pdf": ".pdf",
    "text/plain": ".txt",
    "text/markdown": ".md",
    "text/csv": ".csv",
    "text/tab-separated-values": ".tsv",
    "application/json": ".json",
    "application/xml": ".xml",
    "text/xml": ".xml",
    "application/zip": ".zip",
    "application/gzip": ".gz",
    "application/x-tar": ".tar",
    "application/x-7z-compressed": ".7z",
    "application/vnd.rar": ".rar",
    "application/vnd.ms-excel": ".xls",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
    "application/vnd.ms-excel.sheet.binary.macroenabled.12": ".xlsb",
    "application/vnd.ms-excel.sheet.macroenabled.12": ".xlsm",
    "application/msword": ".doc",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
    "application/vnd.ms-powerpoint": ".ppt",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
    "application/rtf": ".rtf",
    "application/vnd.oasis.opendocument.text": ".odt",
    "application/vnd.oasis.opendocument.spreadsheet": ".ods",
    "application/vnd.oasis.opendocument.presentation": ".odp",
  };
  const fromType = byType[normalizedType];
  if (fromType) return fromType;

  try {
    const parsedUrl = new URL(mediaUrl);
    const ext = path.extname(parsedUrl.pathname);
    if (ext) return ext;
  } catch {
    // ignore
  }

  if (kind === "video") return ".mp4";
  if (kind === "audio") return ".m4a";
  if (kind === "image") return ".jpg";
  return ".bin";
}

export function parseMaxInboundMediaBytes(): number {
  const raw = process.env.OPENZCA_LISTEN_MEDIA_MAX_BYTES?.trim();
  if (!raw) return 20 * 1024 * 1024;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return 20 * 1024 * 1024;
  return Math.trunc(parsed);
}

export function parseMaxInboundMediaFiles(): number {
  const raw = process.env.OPENZCA_LISTEN_MEDIA_MAX_FILES?.trim();
  if (!raw) return 4;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return 4;
  return Math.min(Math.max(Math.trunc(parsed), 1), 16);
}

export function parseInboundMediaFetchTimeoutMs(): number {
  const raw = process.env.OPENZCA_LISTEN_MEDIA_FETCH_TIMEOUT_MS?.trim();
  if (!raw) return 10_000;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return 10_000;
  return Math.trunc(parsed);
}

export function resolveOpenClawMediaDir(): string {
  const stateDir =
    process.env.OPENCLAW_STATE_DIR?.trim() ||
    process.env.CLAWDBOT_STATE_DIR?.trim() ||
    path.join(os.homedir(), ".openclaw");
  return path.join(stateDir, "media");
}

export function resolveInboundMediaDir(profile: string): string {
  const configuredRaw = process.env.OPENZCA_LISTEN_MEDIA_DIR?.trim();
  if (configuredRaw) {
    const configured = normalizeMediaInput(configuredRaw);
    return path.isAbsolute(configured) ? configured : path.resolve(process.cwd(), configured);
  }
  const legacyRequested = process.env.OPENZCA_LISTEN_MEDIA_LEGACY_DIR?.trim() === "1";
  if (legacyRequested) {
    return path.join(getProfileDir(profile), "inbound-media");
  }
  return path.join(resolveOpenClawMediaDir(), "openzca", profile, "inbound");
}

export async function cacheInboundMediaToProfile(
  profile: string,
  mediaUrl: string,
  kind: InboundMediaKind,
): Promise<{ mediaPath: string; mediaType: string | null } | null> {
  const maxBytes = parseMaxInboundMediaBytes();
  const timeoutMs = parseInboundMediaFetchTimeoutMs();
  const controller = timeoutMs > 0 ? new AbortController() : undefined;
  const timeoutId =
    controller && timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null;
  let response: Response;
  try {
    response = await fetch(mediaUrl, controller ? { signal: controller.signal } : undefined);
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new Error(`Timed out downloading inbound media: ${mediaUrl} (${timeoutMs}ms)`);
    }
    throw error;
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  }
  if (!response.ok) {
    throw new Error(`Failed to download inbound media: ${mediaUrl} (${response.status})`);
  }

  const mediaType = response.headers.get("content-type");
  const contentLengthRaw = response.headers.get("content-length");
  const contentLength = contentLengthRaw ? Number(contentLengthRaw) : Number.NaN;
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    return null;
  }

  const data = Buffer.from(await response.arrayBuffer());
  if (data.length === 0 || data.length > maxBytes) {
    return null;
  }

  const dir = resolveInboundMediaDir(profile);
  await fs.mkdir(dir, { recursive: true });

  const ext = mediaExtFromTypeOrUrl(mediaType, mediaUrl, kind);
  const id = `${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
  const mediaPath = path.join(dir, `${id}${ext}`);
  await fs.writeFile(mediaPath, data);

  return { mediaPath, mediaType };
}

export async function cacheRemoteMediaEntries(params: {
  profile: string;
  urls: string[];
  kind: InboundMediaKind;
  command: DebugScope;
  warningLabel: string;
  debugErrorEvent: string;
  debugUrlKey: string;
}): Promise<Array<{ mediaPath?: string; mediaUrl?: string; mediaType?: string }>> {
  if (params.urls.length === 0) return [];

  return Promise.all(
    params.urls.map(async (mediaUrl) => {
      let mediaPath: string | undefined;
      let mediaType: string | null = null;
      try {
        const cached = await cacheInboundMediaToProfile(params.profile, mediaUrl, params.kind);
        if (cached) {
          mediaPath = cached.mediaPath;
          mediaType = cached.mediaType;
        }
      } catch (error) {
        console.error(
          `Warning: failed to cache ${params.warningLabel} (${error instanceof Error ? error.message : String(error)})`,
        );
        writeDebugLine(
          params.debugErrorEvent,
          {
            profile: params.profile,
            [params.debugUrlKey]: mediaUrl,
            message: error instanceof Error ? error.message : String(error),
          },
          params.command,
        );
      }

      return {
        mediaPath,
        mediaUrl,
        mediaType: mediaType ?? undefined,
      };
    }),
  );
}

export function summarizeStructuredContent(msgType: unknown, content: unknown): string {
  const normalizedType = normalizeMessageType(msgType);
  const record = asObject(content);

  if (normalizedType.includes("link") && record) {
    const href = getStringCandidate(record, ["href", "url", "src"]);
    if (href) return href;
  }

  if (record) {
    const candidateText = getStringCandidate(record, [
      "msg",
      "message",
      "text",
      "caption",
      "title",
      "description",
      "fileName",
      "name",
      "href",
      "url",
      "src",
    ]);
    if (candidateText) return candidateText;
  }

  return normalizedType ? `<non-text:${normalizedType}>` : "<non-text-message>";
}

export function buildMediaAttachedText(params: {
  mediaEntries: Array<{ mediaPath?: string; mediaUrl?: string; mediaType?: string | null }>;
  fallbackKind?: InboundMediaKind | null;
  caption?: string;
}): string {
  const entries = params.mediaEntries
    .map((entry) => ({
      pathOrUrl: entry.mediaPath ?? entry.mediaUrl,
      mediaPath: entry.mediaPath,
      mediaUrl: entry.mediaUrl,
      mediaType: entry.mediaType,
    }))
    .filter((entry) => Boolean(entry.pathOrUrl));
  if (entries.length === 0) {
    return params.caption?.trim() || "";
  }

  const fallbackType =
    params.fallbackKind === "image"
      ? "image/*"
      : params.fallbackKind === "video"
        ? "video/*"
        : params.fallbackKind === "audio"
          ? "audio/*"
          : undefined;
  const multiple = entries.length > 1;
  const lines: string[] = [];
  if (multiple) {
    lines.push(`[media attached: ${entries.length} files]`);
  }
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    const type = entry.mediaType?.trim() || fallbackType;
    const typePart = type ? ` (${type})` : "";
    const urlPart = entry.mediaPath && entry.mediaUrl ? ` | ${entry.mediaUrl}` : "";
    const prefix = multiple
      ? `[media attached ${index + 1}/${entries.length}: `
      : "[media attached: ";
    lines.push(`${prefix}${entry.pathOrUrl}${typePart}${urlPart}]`);
  }
  const mediaNote = lines.join("\n");

  if (params.caption?.trim()) {
    return `${mediaNote}\n${params.caption.trim()}`;
  }

  return mediaNote;
}

export type QuoteContext = {
  ownerId?: string;
  senderName?: string;
  msg?: string;
  attach?: unknown;
  mediaUrl?: string;
  mediaUrls?: string[];
  mediaType?: string;
  mediaTypes?: string[];
  mediaPath?: string;
  mediaPaths?: string[];
  ts?: number;
  cliMsgId?: string;
  globalMsgId?: string;
  cliMsgType?: number;
};

export type InboundMention = {
  uid: string;
  pos?: number;
  len?: number;
  type?: number;
  text?: string;
};

export function parseToggleDefaultTrue(value: string | undefined): boolean {
  if (value === undefined) return true;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return true;
}

export function truncatePreview(value: string, maxLength = 220): string {
  const normalized = value.trim();
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, Math.max(maxLength - 3, 1))}...`;
}

export function normalizeQuoteContext(value: unknown): QuoteContext | null {
  const normalized = normalizeStructuredContent(value);
  const record = asObject(normalized);
  if (!record) return null;

  const ownerId = getStringCandidate(record, [
    "ownerId",
    "uidFrom",
    "fromId",
    "senderId",
    "uid",
  ]);
  const senderName = getStringCandidate(record, [
    "fromD",
    "senderName",
    "dName",
    "displayName",
    "name",
  ]);
  const msg = getStringCandidate(record, [
    "msg",
    "message",
    "text",
    "content",
    "title",
    "description",
  ]);
  const cliMsgId = getStringCandidate(record, ["cliMsgId"]);
  const globalMsgId = getStringCandidate(record, ["globalMsgId", "msgId", "realMsgId"]);
  const cliMsgType =
    typeof record.cliMsgType === "number" && Number.isFinite(record.cliMsgType)
      ? Math.trunc(record.cliMsgType)
      : undefined;
  const attach =
    record.attach === undefined ? undefined : normalizeStructuredContent(record.attach);
  const mediaUrlSet = new Set<string>();
  if (attach !== undefined) {
    collectHttpUrls(attach, mediaUrlSet);
  }
  const tsRaw = record.ts;
  const tsNumeric =
    typeof tsRaw === "number" ? tsRaw : typeof tsRaw === "string" ? Number(tsRaw) : Number.NaN;
  const ts = Number.isFinite(tsNumeric) ? Math.trunc(tsNumeric) : undefined;

  if (!ownerId && !senderName && !msg && !cliMsgId && !globalMsgId && attach === undefined) {
    return null;
  }

  return {
    ownerId: ownerId || undefined,
    senderName: senderName || undefined,
    msg: msg || undefined,
    attach,
    mediaUrls: mediaUrlSet.size > 0 ? [...mediaUrlSet] : undefined,
    ts,
    cliMsgId: cliMsgId || undefined,
    globalMsgId: globalMsgId || undefined,
    cliMsgType,
  };
}

export function buildReplyContextText(quote: QuoteContext): string {
  const from = quote.senderName || quote.ownerId || "unknown";
  const messageText = quote.msg?.trim() || "";
  const attachText =
    quote.attach !== undefined ? summarizeStructuredContent("quote", quote.attach) : "";
  let summary = messageText || attachText;
  if (
    !summary ||
    summary === "<non-text:quote>" ||
    summary === "<non-text-message>"
  ) {
    if (quote.mediaUrls && quote.mediaUrls.length > 0) {
      summary =
        quote.mediaUrls.length > 1
          ? `${quote.mediaUrls[0]} (+${quote.mediaUrls.length - 1} more)`
          : quote.mediaUrls[0];
    } else {
      summary = "<quoted-message>";
    }
  }
  return `[reply context: ${from}: ${truncatePreview(summary.replace(/\s+/g, " "))}]`;
}

export function buildReplyMediaAttachedText(params: {
  mediaEntries: Array<{ mediaPath?: string; mediaUrl?: string; mediaType?: string | null }>;
}): string {
  const entries = params.mediaEntries
    .map((entry) => ({
      pathOrUrl: entry.mediaPath ?? entry.mediaUrl,
      mediaPath: entry.mediaPath,
      mediaUrl: entry.mediaUrl,
      mediaType: entry.mediaType,
    }))
    .filter((entry) => Boolean(entry.pathOrUrl));
  if (entries.length === 0) return "";

  const multiple = entries.length > 1;
  const lines: string[] = [];
  if (multiple) {
    lines.push(`[reply media attached: ${entries.length} files]`);
  }
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    const typePart = entry.mediaType?.trim() ? ` (${entry.mediaType.trim()})` : "";
    const urlPart = entry.mediaPath && entry.mediaUrl ? ` | ${entry.mediaUrl}` : "";
    const prefix = multiple
      ? `[reply media attached ${index + 1}/${entries.length}: `
      : "[reply media attached: ";
    lines.push(`${prefix}${entry.pathOrUrl}${typePart}${urlPart}]`);
  }

  return lines.join("\n");
}

export function parseOptionalInt(value: unknown): number | undefined {
  const numeric =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Number(value)
        : Number.NaN;
  if (!Number.isFinite(numeric)) return undefined;
  return Math.trunc(numeric);
}

export function buildInboundMention(record: Record<string, unknown>, rawText: string): InboundMention | null {
  const uid = getStringCandidate(record, ["uid", "userId", "user_id", "id"]);
  if (!uid) return null;

  const pos = parseOptionalInt(record.pos ?? record.offset ?? record.start ?? record.index);
  const len = parseOptionalInt(record.len ?? record.length);
  const type = parseOptionalInt(record.type ?? record.kind);
  let text =
    getStringCandidate(record, ["text", "label", "name"]) ||
    (typeof pos === "number" &&
    typeof len === "number" &&
    len > 0 &&
    pos >= 0 &&
    pos < rawText.length
      ? rawText.slice(pos, Math.min(rawText.length, pos + len))
      : "");

  if (!text.trim()) {
    text = "";
  }

  return {
    uid,
    ...(typeof pos === "number" ? { pos } : {}),
    ...(typeof len === "number" ? { len } : {}),
    ...(typeof type === "number" ? { type } : {}),
    ...(text ? { text } : {}),
  };
}

export function collectInboundMentions(
  value: unknown,
  sink: Map<string, InboundMention>,
  rawText: string,
  depth = 0,
): void {
  if (depth > 6 || sink.size >= 64 || value === null || value === undefined) {
    return;
  }

  if (typeof value === "string") {
    if (!looksLikeStructuredJsonString(value)) return;
    try {
      const parsed = JSON.parse(value);
      collectInboundMentions(parsed, sink, rawText, depth + 1);
    } catch {
      // ignore invalid JSON content
    }
    return;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      const mention = asObject(item) ? buildInboundMention(item as Record<string, unknown>, rawText) : null;
      if (mention) {
        const key = `${mention.uid}|${mention.pos ?? ""}|${mention.len ?? ""}|${mention.type ?? ""}`;
        sink.set(key, mention);
        continue;
      }
      collectInboundMentions(item, sink, rawText, depth + 1);
      if (sink.size >= 64) return;
    }
    return;
  }

  const record = asObject(value);
  if (!record) return;

  const direct = buildInboundMention(record, rawText);
  if (direct) {
    const key = `${direct.uid}|${direct.pos ?? ""}|${direct.len ?? ""}|${direct.type ?? ""}`;
    sink.set(key, direct);
  }

  const mentionKeys = [
    "mentions",
    "mentionInfo",
    "mention_info",
    "mentionList",
    "mention_list",
    "mention",
  ];
  for (const key of mentionKeys) {
    if (!(key in record)) continue;
    collectInboundMentions(record[key], sink, rawText, depth + 1);
    if (sink.size >= 64) return;
  }

  for (const nested of Object.values(record)) {
    collectInboundMentions(nested, sink, rawText, depth + 1);
    if (sink.size >= 64) return;
  }
}

export function extractInboundMentions(params: {
  messageData: Record<string, unknown>;
  parsedContent: unknown;
  rawText: string;
}): InboundMention[] {
  const sink = new Map<string, InboundMention>();
  const candidates: unknown[] = [
    params.messageData.mentions,
    params.messageData.mentionInfo,
    params.messageData.mention_info,
    params.messageData.mentionList,
    params.messageData.mention_list,
    params.messageData.mention,
    params.messageData.content,
    params.parsedContent,
  ];
  for (const candidate of candidates) {
    collectInboundMentions(candidate, sink, params.rawText);
    if (sink.size >= 64) break;
  }
  return [...sink.values()];
}
