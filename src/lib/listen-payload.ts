// The message payload `zca listen --raw` prints and POSTs to `--webhook`. `listen` and `msg since` both
// build it here, so a message read back from history has the same shape as when it arrived live.
import { ThreadType } from "zca-js";
import {
  buildMediaAttachedText,
  buildReplyContextText,
  buildReplyMediaAttachedText,
  detectInboundMediaKind,
  extractInboundMentions,
  getStringCandidate,
  normalizeQuoteContext,
  normalizeStructuredContent,
  resolvePreferredMediaUrls,
  summarizeStructuredContent,
  type InboundMediaKind,
  type InboundMention,
  type QuoteContext,
} from "./listen-inbound.js";
import { extractInboundPollInfo, type InboundPollInfo } from "./listen-poll.js";
import { toEpochMs, toEpochSeconds } from "./runtime.js";
import {
  isStickerMessageType,
  parseStickerContent,
  stickerMediaUrl,
  type InboundSticker,
  type StickerImage,
} from "./sticker.js";

/** A zca-js UserMessage / GroupMessage (live `message` event or an `old_messages` entry). */
export type InboundMessageLike = {
  threadId: string;
  type: ThreadType;
  data: Record<string, unknown> & { msgId?: unknown; cliMsgId?: unknown; uidFrom?: unknown; ts?: unknown };
};

export type InboundMediaEntry = { mediaPath?: string; mediaUrl?: string; mediaType?: string };

/** What a message carries before any media is fetched. */
export type InboundMessageAnalysis = {
  messageData: Record<string, unknown>;
  rawContent: unknown;
  msgType: string;
  quote: QuoteContext | null;
  parsedContent: unknown;
  hasParsedStructuredContent: boolean;
  rawText: string;
  mediaKind: InboundMediaKind | null;
  sticker: InboundSticker | null;
  /** Media URLs of the message (at most `maxMediaFiles`); `listen` caches them to disk. */
  remoteMediaUrls: string[];
  /** Media URLs of the quoted message, when quote media is downloaded. */
  quoteRemoteMediaUrls: string[];
};

export async function analyzeInboundMessage(
  message: InboundMessageLike,
  options: {
    maxMediaFiles: number;
    downloadQuoteMedia: boolean;
    /** Looks up a sticker's image (listen: api.getStickersDetail, memoized). */
    resolveStickerUrl?: (id: number) => Promise<StickerImage | undefined>;
  },
): Promise<InboundMessageAnalysis> {
  const messageData = message.data as Record<string, unknown>;
  const rawContent = messageData.content;
  const msgType = getStringCandidate(messageData, ["msgType"]);
  const quote = normalizeQuoteContext(messageData.quote);
  const parsedContent = normalizeStructuredContent(rawContent);
  const hasParsedStructuredContent = parsedContent !== rawContent;
  const rawText = typeof rawContent === "string" ? rawContent : "";

  const mediaKind = detectInboundMediaKind(msgType, parsedContent);
  const maxMediaFiles = options.maxMediaFiles;
  let remoteMediaUrls =
    mediaKind && maxMediaFiles > 0
      ? resolvePreferredMediaUrls(mediaKind, parsedContent).slice(0, maxMediaFiles)
      : [];
  // Stickers carry only { id, catId, type }: look the image up so it is cached like a photo.
  // An animated sticker caches its sprite and carries frames/frameMs (see lib/sticker.ts).
  const sticker = isStickerMessageType(msgType) ? parseStickerContent(parsedContent) : null;
  if (sticker) {
    if (options.resolveStickerUrl) {
      Object.assign(sticker, await options.resolveStickerUrl(sticker.id));
    }
    const stickerUrl = stickerMediaUrl(sticker);
    if (stickerUrl && remoteMediaUrls.length === 0 && maxMediaFiles > 0) {
      remoteMediaUrls = [stickerUrl];
    }
  }
  const quoteRemoteMediaUrls =
    quote && options.downloadQuoteMedia && maxMediaFiles > 0
      ? (quote.mediaUrls ?? []).slice(0, maxMediaFiles)
      : [];

  return {
    messageData,
    rawContent,
    msgType,
    quote,
    parsedContent,
    hasParsedStructuredContent,
    rawText,
    mediaKind,
    sticker,
    remoteMediaUrls,
    quoteRemoteMediaUrls,
  };
}

/** Media entries for URLs that are not downloaded (`msg since`): URL only, no local path. */
export function urlOnlyMediaEntries(urls: string[]): InboundMediaEntry[] {
  return urls.map((mediaUrl) => ({ mediaPath: undefined, mediaUrl, mediaType: undefined }));
}

export type ListenMessagePayload = Record<string, unknown> & {
  threadId: string;
  msgId: unknown;
  cliMsgId: unknown;
  content: string;
  senderId: unknown;
  senderName?: string;
};

export type BuiltListenMessage = {
  payload: ListenMessagePayload;
  /** `content` of the payload. */
  processedText: string;
  rawText: string;
  rawContent: unknown;
  messageData: Record<string, unknown>;
  msgType: string;
  chatType: "group" | "user";
  senderId: string;
  senderDisplayName?: string;
  toId?: string;
  threadName?: string;
  quote: QuoteContext | null;
  mentions: InboundMention[];
  poll: InboundPollInfo | null;
  timestampMs: number;
  mediaKind: InboundMediaKind | null;
};

function pickValues(entries: InboundMediaEntry[], key: "mediaUrl" | "mediaType"): string[] {
  const local = entries.filter((entry) => Boolean(entry.mediaPath));
  return (local.length > 0 ? local : entries)
    .map((entry) => entry[key])
    .filter((value): value is string => Boolean(value));
}

/**
 * Builds the `listen --raw` payload of one message, or null when `listen` would skip it (no text, no
 * media, no reply context, or a `--prefix` that does not match).
 */
export function buildListenMessagePayload(
  message: InboundMessageLike,
  analysis: InboundMessageAnalysis,
  options: {
    mediaEntries: InboundMediaEntry[];
    quoteMediaEntries: InboundMediaEntry[];
    includeReplyContext: boolean;
    prefix?: string;
  },
): BuiltListenMessage | null {
  const { messageData, rawContent, msgType, parsedContent, hasParsedStructuredContent, rawText, mediaKind, sticker } =
    analysis;
  let quote = analysis.quote;
  const { mediaEntries, quoteMediaEntries } = options;

  const mediaPaths = mediaEntries.filter((entry) => Boolean(entry.mediaPath)).map((entry) => entry.mediaPath as string);
  const mediaUrls = pickValues(mediaEntries, "mediaUrl");
  const mediaTypes = pickValues(mediaEntries, "mediaType");
  const mediaPath = mediaPaths[0];
  const mediaUrl = mediaUrls[0];
  const mediaType = mediaTypes[0];

  const quoteMediaPaths = quoteMediaEntries
    .filter((entry) => Boolean(entry.mediaPath))
    .map((entry) => entry.mediaPath as string);
  const quoteMediaUrls = pickValues(quoteMediaEntries, "mediaUrl");
  const quoteMediaTypes = pickValues(quoteMediaEntries, "mediaType");
  const quoteMediaPath = quoteMediaPaths[0];
  const quoteMediaUrl = quoteMediaUrls[0];
  const quoteMediaType = quoteMediaTypes[0];

  if (quote) {
    quote = {
      ...quote,
      mediaPath: quoteMediaPath,
      mediaPaths: quoteMediaPaths.length > 0 ? quoteMediaPaths : undefined,
      mediaUrl: quoteMediaUrl,
      mediaUrls: quoteMediaUrls.length > 0 ? quoteMediaUrls : quote.mediaUrls,
      mediaType: quoteMediaType,
      mediaTypes: quoteMediaTypes.length > 0 ? quoteMediaTypes : undefined,
    };
  }
  const replyContextText = options.includeReplyContext && quote ? buildReplyContextText(quote) : "";
  const replyMediaText =
    options.includeReplyContext && quoteMediaEntries.length > 0
      ? buildReplyMediaAttachedText({ mediaEntries: quoteMediaEntries })
      : "";

  const caption = sticker
    ? ""
    : rawText.trim().length > 0 && !hasParsedStructuredContent
      ? rawText.trim()
      : summarizeStructuredContent(msgType, parsedContent);
  let processedText = mediaEntries.length
    ? buildMediaAttachedText({
        mediaEntries,
        fallbackKind: mediaKind,
        caption,
      })
    : rawText.trim().length > 0 && !hasParsedStructuredContent
      ? rawText
      : summarizeStructuredContent(msgType, parsedContent);

  if (!processedText.trim() && !replyContextText && !replyMediaText) return null;

  if (options.prefix && processedText.trim().length > 0) {
    if (!processedText.startsWith(options.prefix)) return null;
    processedText = processedText.slice(options.prefix.length).trimStart();
  }

  if (replyMediaText) {
    processedText = processedText.trim() ? `${processedText}\n${replyMediaText}` : replyMediaText;
  }
  if (replyContextText) {
    processedText = processedText.trim() ? `${processedText}\n${replyContextText}` : replyContextText;
  }

  const chatType = message.type === ThreadType.Group ? "group" : "user";
  const senderId = getStringCandidate(messageData, ["uidFrom"]) || (message.data.uidFrom as string);
  const senderDisplayNameRaw = getStringCandidate(messageData, ["dName", "fromD", "senderName", "displayName"]);
  const senderDisplayName = senderDisplayNameRaw || undefined;
  // Keep DM metadata senderName empty so downstream prefers stable numeric ids.
  const senderNameForMetadata = message.type === ThreadType.Group ? senderDisplayName : undefined;
  const toId = getStringCandidate(messageData, ["idTo"]) || undefined;
  const threadName =
    typeof messageData.threadName === "string"
      ? messageData.threadName
      : typeof messageData.tName === "string"
        ? messageData.tName
        : undefined;
  // A sticker's { id, type } is not a mention.
  const mentions = sticker
    ? []
    : extractInboundMentions({
        messageData,
        parsedContent,
        rawText,
      });
  const mentionIds = mentions.map((item) => item.uid);
  const poll = extractInboundPollInfo(messageData, parsedContent);
  const timestamp = toEpochSeconds(message.data.ts);
  const timestampMs = toEpochMs(message.data.ts);

  // Field order is part of the output: keep it.
  const payload = {
    threadId: message.threadId,
    targetId: message.threadId,
    conversationId: message.threadId,
    msgId: message.data.msgId,
    cliMsgId: message.data.cliMsgId,
    content: processedText,
    type: message.type,
    timestamp,
    msgType: msgType || undefined,
    quote: quote ?? undefined,
    quoteMediaPath,
    quoteMediaPaths: quoteMediaPaths.length > 0 ? quoteMediaPaths : undefined,
    quoteMediaUrl,
    quoteMediaUrls: quoteMediaUrls.length > 0 ? quoteMediaUrls : undefined,
    quoteMediaType,
    quoteMediaTypes: quoteMediaTypes.length > 0 ? quoteMediaTypes : undefined,
    mediaPath,
    mediaPaths: mediaPaths.length > 0 ? mediaPaths : undefined,
    mediaUrl,
    mediaUrls: mediaUrls.length > 0 ? mediaUrls : undefined,
    mediaType,
    mediaTypes: mediaTypes.length > 0 ? mediaTypes : undefined,
    mediaKind: mediaKind ?? undefined,
    sticker: sticker ?? undefined,
    mentions: mentions.length > 0 ? mentions : undefined,
    mentionIds: mentionIds.length > 0 ? mentionIds : undefined,
    poll: poll ?? undefined,
    pollId: poll?.pollId,
    pollTitle: poll?.title,
    pollOptionIds: poll?.optionIds,
    rawMessage: poll ? message.data : undefined,
    metadata: {
      isGroup: message.type === ThreadType.Group,
      chatType,
      threadId: message.threadId,
      targetId: message.threadId,
      threadName,
      senderName: senderNameForMetadata,
      senderDisplayName,
      senderId,
      fromId: senderId,
      toId,
      msgType: msgType || undefined,
      quote: quote ?? undefined,
      quoteMediaPath,
      quoteMediaPaths: quoteMediaPaths.length > 0 ? quoteMediaPaths : undefined,
      quoteMediaUrl,
      quoteMediaUrls: quoteMediaUrls.length > 0 ? quoteMediaUrls : undefined,
      quoteMediaType,
      quoteMediaTypes: quoteMediaTypes.length > 0 ? quoteMediaTypes : undefined,
      timestamp,
      mediaPath,
      mediaPaths: mediaPaths.length > 0 ? mediaPaths : undefined,
      mediaUrl,
      mediaUrls: mediaUrls.length > 0 ? mediaUrls : undefined,
      mediaType,
      mediaTypes: mediaTypes.length > 0 ? mediaTypes : undefined,
      mediaKind: mediaKind ?? undefined,
      sticker: sticker ?? undefined,
      mentions: mentions.length > 0 ? mentions : undefined,
      mentionIds: mentionIds.length > 0 ? mentionIds : undefined,
      mentionCount: mentions.length > 0 ? mentions.length : undefined,
      poll: poll ?? undefined,
      pollId: poll?.pollId,
      pollTitle: poll?.title,
      pollOptionIds: poll?.optionIds,
      rawMessage: poll ? message.data : undefined,
    },
    // Backward-compatible convenience fields.
    chatType,
    senderId,
    senderName: senderDisplayName,
    senderDisplayName,
    toId,
    ts: message.data.ts,
  };

  return {
    payload,
    processedText,
    rawText,
    rawContent,
    messageData,
    msgType,
    chatType,
    senderId,
    senderDisplayName,
    toId,
    threadName,
    quote,
    mentions,
    poll,
    timestampMs,
    mediaKind,
  };
}
