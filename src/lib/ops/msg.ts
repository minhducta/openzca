// `msg` commands.
import { DestType, ThreadType, type API } from "zca-js";
import { writeDebugLine } from "../debug-log.js";
import { persistOutgoingMessageBestEffort, resolveSendReplyQuote, scheduleDbWrite, shouldWriteToDb } from "../db-helpers.js";
import { listRecentMessages } from "../db.js";
import { fetchRecentGroupMessagesViaApi, fetchRecentUserMessagesViaListener } from "../history.js";
import { tryUploadViaListenerIpc } from "../listener-ipc.js";
import { assertFilesExist, downloadUrlsToTempFiles, isHttpUrl, normalizeInputList, normalizeMediaInput } from "../media.js";
import { asThreadType, parsePositiveIntFromEnv, retrySendMethod } from "../runtime.js";
import {
  buildTextSendPayload,
  planTextSendPayloadsForDelivery,
  ZALO_TEXT_MESSAGE_MAX_LENGTH,
  ZALO_TEXT_REQUEST_PARAMS_MAX_ESTIMATE,
} from "../text-send.js";
import { isFfmpegAvailable, planVideoSendMode, sendNativeVideo } from "../video-send.js";
import { getVoicePublishCommandFromEnv, normalizeVoiceForPublish, publishVoiceFile } from "../voice-send.js";
import { listGroupMentionMembers, parseReaction, resolveUploadThreadType } from "../zalo-directory.js";
import {
  buildSincePayloads,
  crawlMessagesSince,
  isSinceComplete,
  SINCE_DEFAULT_LOOKBACK_MS,
  SINCE_DEFAULT_MAX_PAGES,
  SINCE_MAX_PAGES_LIMIT,
  type SinceStopReason,
  type SinceStream,
} from "../msg-since.js";
import type { ListenMessagePayload } from "../listen-payload.js";
import { createStickerUrlResolver } from "../sticker.js";
import { badRequest, OpError, type OpContext } from "./context.js";

type GroupFlag = { group?: boolean };

async function checkLocalFiles(ctx: OpContext, files: string[]): Promise<string[]> {
  const checked: string[] = [];
  for (const file of files) {
    checked.push(await ctx.checkLocalPath(file));
  }
  return checked;
}

export type MsgSendInput = GroupFlag & {
  threadId: string;
  message: string;
  raw?: boolean;
  replyId?: string;
  replyMessage?: string;
};

export async function msgSend(ctx: OpContext, input: MsgSendInput): Promise<unknown> {
  const { profile } = ctx;
  const api = await ctx.getApi();
  const { threadId, message } = input;
  const threadType = asThreadType(input.group);
  const textPayload = await buildTextSendPayload({
    message,
    raw: input.raw,
    threadType,
    threadId,
    listGroupMembers: threadType === ThreadType.Group ? (groupId) => listGroupMentionMembers(api, groupId) : undefined,
  });
  const quote = await resolveSendReplyQuote({
    profile,
    api,
    threadId,
    threadType,
    replyId: input.replyId,
    replyMessage: input.replyMessage,
  });
  const payload =
    quote || typeof textPayload !== "string"
      ? {
          ...(typeof textPayload === "string" ? { msg: textPayload } : textPayload),
          ...(quote ? { quote } : {}),
        }
      : textPayload;

  const deliveryPlan = planTextSendPayloadsForDelivery({
    payload: textPayload,
    threadType,
    threadId,
    maxMessageLength: parsePositiveIntFromEnv("OPENZCA_TEXT_MESSAGE_MAX_LENGTH", ZALO_TEXT_MESSAGE_MAX_LENGTH),
    maxRequestParamsLengthEstimate: parsePositiveIntFromEnv(
      "OPENZCA_TEXT_REQUEST_PARAMS_MAX_ESTIMATE",
      ZALO_TEXT_REQUEST_PARAMS_MAX_ESTIMATE,
    ),
  });
  const payloadChunks = deliveryPlan.chunks;
  const sendMessage = retrySendMethod(
    api.sendMessage.bind(api),
    ctx.scope,
    (_payload, targetThreadId, targetThreadType) => ({
      kind: "msg.send",
      threadId: targetThreadId,
      threadType: targetThreadType === ThreadType.Group ? "group" : "user",
    }),
  );
  const responses: Array<Awaited<ReturnType<typeof api.sendMessage>>> = [];
  const sentPayloads: Array<typeof payload> = [];
  for (let index = 0; index < payloadChunks.length; index += 1) {
    const chunk = payloadChunks[index];
    const chunkPayload =
      quote && index === 0
        ? {
            ...(typeof chunk === "string" ? { msg: chunk } : chunk),
            quote,
          }
        : chunk;
    sentPayloads.push(chunkPayload);
    responses.push(await sendMessage(chunkPayload, threadId, threadType));
  }

  const response =
    responses.length === 1
      ? responses[0]
      : {
          chunked: true,
          chunkCount: responses.length,
          msgId: responses.at(-1)?.message?.msgId?.toString(),
          response: responses,
        };

  if (await shouldWriteToDb(profile)) {
    scheduleDbWrite(profile, ctx.scope, "msg.send.db.persist_error", async () => {
      if (payloadChunks.length === 1) {
        await persistOutgoingMessageBestEffort({
          profile,
          api,
          threadId,
          group: input.group,
          text: message,
          msgType: "text",
          response,
          rawPayload: payload,
        });
        return;
      }

      for (let index = 0; index < payloadChunks.length; index += 1) {
        const chunk = sentPayloads[index];
        const chunkText = typeof chunk === "string" ? chunk : chunk.msg;
        await persistOutgoingMessageBestEffort({
          profile,
          api,
          threadId,
          group: input.group,
          text: chunkText,
          msgType: "text",
          response: responses[index],
          rawPayload: chunk,
        });
      }
    });
  }
  return response;
}

export type MsgImageInput = GroupFlag & { threadId: string; file?: string; url?: string[]; message?: string };

export async function msgImage(ctx: OpContext, input: MsgImageInput): Promise<unknown> {
  const { profile, scope } = ctx;
  const api = await ctx.getApi();
  const { threadId } = input;
  const sendMessage = retrySendMethod(
    api.sendMessage.bind(api),
    scope,
    (payload, targetThreadId, targetThreadType) => ({
      kind: "msg.image",
      threadId: targetThreadId,
      threadType: targetThreadType === ThreadType.Group ? "group" : "user",
      attachmentCount:
        payload && typeof payload === "object" && Array.isArray((payload as { attachments?: unknown[] }).attachments)
          ? (payload as { attachments: unknown[] }).attachments.length
          : undefined,
    }),
  );

  const normalizedFile = input.file ? normalizeMediaInput(input.file) : undefined;
  const files = [normalizedFile, ...normalizeInputList(input.url)].filter(Boolean) as string[];
  const urlInputs = files.filter((entry) => isHttpUrl(entry));
  const localInputs = await checkLocalFiles(ctx, files.filter((entry) => !isHttpUrl(entry)));
  writeDebugLine(
    "msg.image.inputs",
    {
      threadId,
      isGroup: Boolean(input.group),
      localInputs,
      urlInputs,
    },
    scope,
  );

  const downloaded = await downloadUrlsToTempFiles(urlInputs);
  try {
    const attachments = [...localInputs, ...downloaded.files];
    if (attachments.length === 0) {
      throw badRequest("Provide at least one image file or --url.");
    }
    await assertFilesExist(attachments);

    const response = await sendMessage(
      {
        msg: input.message ?? "",
        attachments,
      },
      threadId,
      asThreadType(input.group),
    );

    if (await shouldWriteToDb(profile)) {
      scheduleDbWrite(profile, scope, "msg.image.db.persist_error", async () => {
        await persistOutgoingMessageBestEffort({
          profile,
          api,
          threadId,
          group: input.group,
          text: input.message ?? "",
          msgType: "image",
          response,
          rawPayload: {
            msg: input.message ?? "",
            attachments,
          },
          media: attachments.map((item) => ({
            mediaKind: "image",
            mediaPath: isHttpUrl(item) ? undefined : item,
            mediaUrl: isHttpUrl(item) ? item : undefined,
          })),
        });
      });
    }
    return response;
  } finally {
    await downloaded.cleanup();
  }
}

export type MsgVideoInput = GroupFlag & {
  threadId: string;
  file?: string;
  url?: string[];
  message?: string;
  thumbnail?: string;
};

export async function msgVideo(ctx: OpContext, input: MsgVideoInput): Promise<unknown> {
  const { profile, scope } = ctx;
  const api = await ctx.getApi();
  const { threadId } = input;
  const threadType = asThreadType(input.group);

  const normalizedFile = input.file ? normalizeMediaInput(input.file) : undefined;
  const files = [normalizedFile, ...normalizeInputList(input.url)].filter(Boolean) as string[];
  const urlInputs = files.filter((entry) => isHttpUrl(entry));
  const localInputs = await checkLocalFiles(ctx, files.filter((entry) => !isHttpUrl(entry)));
  const normalizedThumbnail = input.thumbnail ? normalizeMediaInput(input.thumbnail) : undefined;
  const thumbnailUrlInputs = normalizedThumbnail && isHttpUrl(normalizedThumbnail) ? [normalizedThumbnail] : [];
  const thumbnailLocalPath =
    normalizedThumbnail && !isHttpUrl(normalizedThumbnail) ? await ctx.checkLocalPath(normalizedThumbnail) : undefined;
  writeDebugLine(
    "msg.video.inputs",
    {
      threadId,
      isGroup: Boolean(input.group),
      localInputs,
      urlInputs,
      thumbnail: normalizedThumbnail,
    },
    scope,
  );

  const downloaded = await downloadUrlsToTempFiles(urlInputs);
  const downloadedThumbnail = await downloadUrlsToTempFiles(thumbnailUrlInputs);
  try {
    const attachments = [...localInputs, ...downloaded.files];
    if (attachments.length === 0) {
      throw badRequest("Provide at least one video file or --url.");
    }
    await assertFilesExist(attachments);
    if (thumbnailLocalPath) {
      await assertFilesExist([thumbnailLocalPath]);
    }

    await ctx.ws.ensureUploadRoute("video");

    const ffmpegAvailable = await isFfmpegAvailable();
    const videoPlan = planVideoSendMode({
      files: attachments,
      ffmpegAvailable,
    });

    const persistVideo = async (response: unknown, rawPayload: unknown, media: Array<{ mediaKind: string; mediaPath?: string; mediaUrl?: string }>) => {
      if (await shouldWriteToDb(profile)) {
        scheduleDbWrite(profile, scope, "msg.video.db.persist_error", async () => {
          await persistOutgoingMessageBestEffort({
            profile,
            api,
            threadId,
            group: input.group,
            text: input.message ?? "",
            msgType: "video",
            response,
            rawPayload,
            media,
          });
        });
      }
    };

    if (videoPlan.mode === "native") {
      const thumbnailPath = thumbnailLocalPath ?? downloadedThumbnail.files[0];
      try {
        const response = await ctx.ws.withUploads(api, async (uploadApi) =>
          sendNativeVideo({
            api: uploadApi,
            threadId,
            threadType,
            videoPath: attachments[0],
            message: input.message,
            thumbnailPath,
          }),
        );

        writeDebugLine(
          "msg.video.native.success",
          {
            threadId,
            isGroup: Boolean(input.group),
            videoPath: attachments[0],
            thumbnailPath: thumbnailPath ?? null,
          },
          scope,
        );
        await persistVideo(
          response,
          {
            msg: input.message ?? "",
            videoPath: attachments[0],
            thumbnailPath: thumbnailPath ?? null,
          },
          [
            {
              mediaKind: "video",
              mediaPath: attachments[0],
            },
          ],
        );
        return response;
      } catch (error) {
        writeDebugLine(
          "msg.video.native.failed",
          {
            threadId,
            isGroup: Boolean(input.group),
            videoPath: attachments[0],
            thumbnailPath: thumbnailPath ?? null,
            message: error instanceof Error ? error.message : String(error),
          },
          scope,
        );
      }
    } else {
      writeDebugLine(
        "msg.video.native.skipped",
        {
          threadId,
          isGroup: Boolean(input.group),
          reason: videoPlan.reason,
        },
        scope,
      );
    }

    const response = await ctx.ws.withUploads(api, async (uploadApi) => {
      const sendMessage = retrySendMethod(
        uploadApi.sendMessage.bind(uploadApi),
        scope,
        (payload, targetThreadId, targetThreadType) => ({
          kind: "msg.video.fallback",
          threadId: targetThreadId,
          threadType: targetThreadType === ThreadType.Group ? "group" : "user",
          attachmentCount:
            payload && typeof payload === "object" && Array.isArray((payload as { attachments?: unknown[] }).attachments)
              ? (payload as { attachments: unknown[] }).attachments.length
              : undefined,
        }),
      );
      return sendMessage(
        {
          msg: input.message ?? "",
          attachments,
        },
        threadId,
        threadType,
      );
    });

    await persistVideo(
      response,
      {
        msg: input.message ?? "",
        attachments,
      },
      attachments.map((item) => ({
        mediaKind: "video",
        mediaPath: isHttpUrl(item) ? undefined : item,
        mediaUrl: isHttpUrl(item) ? item : undefined,
      })),
    );
    return response;
  } finally {
    await downloaded.cleanup();
    await downloadedThumbnail.cleanup();
  }
}

export type MsgVoiceInput = GroupFlag & { threadId: string; file?: string; url?: string[] };

export async function msgVoice(ctx: OpContext, input: MsgVoiceInput): Promise<unknown[]> {
  const { profile, scope } = ctx;
  const api = await ctx.getApi();
  const { threadId } = input;
  const type = asThreadType(input.group);
  const sendVoice = retrySendMethod(
    api.sendVoice.bind(api),
    scope,
    (_payload, targetThreadId, targetThreadType) => ({
      kind: "msg.voice",
      threadId: targetThreadId,
      threadType: targetThreadType === ThreadType.Group ? "group" : "user",
    }),
  );

  const normalizedFile = input.file ? normalizeMediaInput(input.file) : undefined;
  const rawFiles = [normalizedFile, ...normalizeInputList(input.url)].filter(Boolean) as string[];
  if (rawFiles.length === 0) {
    throw badRequest("Provide a voice file or --url.");
  }
  const files: string[] = [];
  for (const entry of rawFiles) {
    files.push(isHttpUrl(entry) ? entry : await ctx.checkLocalPath(entry));
  }

  const urlInputs = files.filter((entry) => isHttpUrl(entry));
  const localInputs = files.filter((entry) => !isHttpUrl(entry));
  const publishCommand = getVoicePublishCommandFromEnv();
  const ffmpegAvailable = localInputs.length > 0 && publishCommand ? await isFfmpegAvailable() : false;
  const usePublishFlow = localInputs.length > 0 && Boolean(publishCommand) && ffmpegAvailable;
  writeDebugLine(
    "msg.voice.inputs",
    {
      threadId,
      isGroup: Boolean(input.group),
      localInputs,
      urlInputs,
      publishConfigured: Boolean(publishCommand),
      ffmpegAvailable: localInputs.length > 0 ? ffmpegAvailable : undefined,
      mode: usePublishFlow ? "publish" : "legacy",
    },
    scope,
  );
  await assertFilesExist(localInputs);

  const publishedLocals: Array<{ mediaPath: string; mediaUrl: string }> = [];
  let uploadedLocals: Awaited<ReturnType<API["uploadAttachment"]>> = [];

  if (usePublishFlow) {
    for (const localInput of localInputs) {
      const normalized = await normalizeVoiceForPublish(localInput);
      try {
        const mediaUrl = await publishVoiceFile(publishCommand!, normalized.path);
        publishedLocals.push({
          mediaPath: localInput,
          mediaUrl,
        });
      } finally {
        await normalized.cleanup();
      }
    }
  } else if (localInputs.length > 0) {
    uploadedLocals = await ctx.ws.withUploads(api, async (uploadApi) =>
      uploadApi.uploadAttachment(localInputs, threadId, type),
    );
  }

  const pendingPublished = [...publishedLocals];
  const pendingUploaded = [...uploadedLocals];
  const outboundVoices: Array<{
    mediaPath?: string;
    mediaUrl: string;
    rawJson?: string;
  }> = [];

  for (const entry of files) {
    if (isHttpUrl(entry)) {
      outboundVoices.push({
        mediaUrl: entry,
      });
      continue;
    }

    if (usePublishFlow) {
      const nextPublished = pendingPublished.shift();
      if (!nextPublished) {
        throw new Error(`Voice publish flow lost local file mapping for: ${entry}`);
      }
      outboundVoices.push(nextPublished);
      continue;
    }

    const nextUploaded = pendingUploaded.shift();
    if (!nextUploaded) {
      throw new Error(`Voice upload flow lost local file mapping for: ${entry}`);
    }
    if (nextUploaded.fileType === "others" || nextUploaded.fileType === "video") {
      outboundVoices.push({
        mediaPath: entry,
        mediaUrl: nextUploaded.fileUrl,
        rawJson: JSON.stringify(nextUploaded),
      });
    }
  }

  if (outboundVoices.length === 0) {
    throw badRequest(
      "No valid voice attachment generated. Use an audio file (e.g. .aac, .mp3, .m4a, .wav, .ogg).",
    );
  }

  const results: unknown[] = [];
  for (const item of outboundVoices) {
    results.push(await sendVoice({ voiceUrl: item.mediaUrl }, threadId, type));
  }

  if (await shouldWriteToDb(profile)) {
    scheduleDbWrite(profile, scope, "msg.voice.db.persist_error", async () => {
      await persistOutgoingMessageBestEffort({
        profile,
        api,
        threadId,
        group: input.group,
        msgType: "voice",
        response: results,
        rawPayload: {
          mode: usePublishFlow ? "publish" : "legacy",
          directUrls: urlInputs,
          published: publishedLocals,
          uploaded: uploadedLocals,
        },
        media: outboundVoices.map((item) => ({
          mediaKind: "voice",
          mediaPath: item.mediaPath,
          mediaUrl: item.mediaUrl,
          rawJson: item.rawJson,
        })),
      });
    });
  }
  return results;
}

export async function msgSticker(
  ctx: OpContext,
  input: GroupFlag & { threadId: string; stickerId: string },
): Promise<unknown> {
  const api = await ctx.getApi();
  const details = await api.getStickersDetail(Number(input.stickerId));
  const first = details[0];
  if (!first) {
    throw badRequest(`Sticker ${input.stickerId} not found.`);
  }

  return api.sendSticker(
    {
      id: Number(first.id),
      cateId: Number(first.cateId),
      type: Number(first.type),
    },
    input.threadId,
    asThreadType(input.group),
  );
}

export async function msgLink(ctx: OpContext, input: GroupFlag & { threadId: string; url: string }): Promise<unknown> {
  const { profile, scope } = ctx;
  const api = await ctx.getApi();
  const { threadId, url } = input;
  const sendLink = retrySendMethod(
    api.sendLink.bind(api),
    scope,
    (_payload, targetThreadId, targetThreadType) => ({
      kind: "msg.link",
      threadId: targetThreadId,
      threadType: targetThreadType === ThreadType.Group ? "group" : "user",
    }),
  );
  const response = await sendLink({ link: url }, threadId, asThreadType(input.group));
  if (await shouldWriteToDb(profile)) {
    scheduleDbWrite(profile, scope, "msg.link.db.persist_error", async () => {
      await persistOutgoingMessageBestEffort({
        profile,
        api,
        threadId,
        group: input.group,
        text: url,
        msgType: "link",
        response,
        rawPayload: { link: url },
      });
    });
  }
  return response;
}

export async function msgCard(
  ctx: OpContext,
  input: GroupFlag & { threadId: string; contactId: string },
): Promise<unknown> {
  const api = await ctx.getApi();
  return api.sendCard({ userId: input.contactId }, input.threadId, asThreadType(input.group));
}

export async function msgReact(
  ctx: OpContext,
  input: GroupFlag & { msgId: string; cliMsgId: string; threadId: string; reaction: string },
): Promise<unknown> {
  const api = await ctx.getApi();
  return api.addReaction(parseReaction(input.reaction), {
    data: {
      msgId: input.msgId,
      cliMsgId: input.cliMsgId,
    },
    threadId: input.threadId,
    type: asThreadType(input.group),
  });
}

export async function msgTyping(ctx: OpContext, input: GroupFlag & { threadId: string }): Promise<unknown> {
  const api = await ctx.getApi();
  return api.sendTypingEvent(input.threadId, asThreadType(input.group), DestType.User);
}

export async function msgForward(
  ctx: OpContext,
  input: GroupFlag & { message: string; targets: string[] },
): Promise<unknown> {
  const api = await ctx.getApi();
  return api.forwardMessage({ message: input.message }, input.targets, asThreadType(input.group));
}

export async function msgDelete(
  ctx: OpContext,
  input: GroupFlag & { msgId: string; cliMsgId: string; uidFrom: string; threadId: string; onlyMe?: boolean },
): Promise<unknown> {
  const api = await ctx.getApi();
  return api.deleteMessage(
    {
      data: {
        msgId: input.msgId,
        cliMsgId: input.cliMsgId,
        uidFrom: input.uidFrom,
      },
      threadId: input.threadId,
      type: asThreadType(input.group),
    },
    Boolean(input.onlyMe),
  );
}

export async function msgUndo(
  ctx: OpContext,
  input: GroupFlag & { msgId: string; cliMsgId: string; threadId: string },
): Promise<unknown> {
  const api = await ctx.getApi();
  return api.undo(
    {
      msgId: input.msgId,
      cliMsgId: input.cliMsgId,
    },
    input.threadId,
    asThreadType(input.group),
  );
}

export async function msgEdit(
  ctx: OpContext,
  input: GroupFlag & { msgId: string; cliMsgId: string; threadId: string; message: string },
): Promise<unknown> {
  const api = await ctx.getApi();
  const type = asThreadType(input.group);
  const sendMessage = retrySendMethod(
    api.sendMessage.bind(api),
    ctx.scope,
    (_payload, targetThreadId, targetThreadType) => ({
      kind: "msg.edit.resend",
      threadId: targetThreadId,
      threadType: targetThreadType === ThreadType.Group ? "group" : "user",
    }),
  );
  const undoResponse = await api.undo(
    {
      msgId: input.msgId,
      cliMsgId: input.cliMsgId,
    },
    input.threadId,
    type,
  );
  const sendResponse = await sendMessage(input.message, input.threadId, type);
  return {
    mode: "undo+send",
    nativeEditSupported: false,
    undo: undoResponse,
    send: sendResponse,
  };
}

export type MsgUploadInput = GroupFlag & {
  threadId: string;
  file?: string;
  url?: string[];
  /** Caption; only the HTTP API sets it. */
  message?: string;
};

export async function msgUpload(ctx: OpContext, input: MsgUploadInput): Promise<unknown> {
  const { profile, scope } = ctx;
  const api = await ctx.getApi();
  const { threadId, file } = input;
  const inputs = normalizeInputList(input.url);
  const urlInputs = inputs.filter((entry) => isHttpUrl(entry));
  const localInputs = inputs.filter((entry) => !isHttpUrl(entry));

  const threadResolution = await resolveUploadThreadType(api, profile, threadId, input.group, scope);
  const normalizedFile = file ? normalizeMediaInput(file) : undefined;
  const localFiles = await checkLocalFiles(ctx, [normalizedFile, ...localInputs].filter(Boolean) as string[]);
  writeDebugLine(
    "msg.upload.inputs",
    {
      threadId,
      explicitGroupFlag: Boolean(input.group),
      isGroup: threadResolution.type === ThreadType.Group,
      threadType: threadResolution.type === ThreadType.Group ? "group" : "user",
      threadTypeReason: threadResolution.reason,
      localFiles,
      urlInputs,
    },
    scope,
  );

  const downloaded = await downloadUrlsToTempFiles(urlInputs);
  try {
    const attachments = [...localFiles, ...downloaded.files];
    if (attachments.length === 0) {
      throw badRequest("Provide file and threadId (upload <file> <threadId>) or use --url.");
    }
    await assertFilesExist(attachments);

    const ipcResult = await tryUploadViaListenerIpc(profile, threadId, threadResolution.type, attachments, scope, {
      message: input.message,
    });
    if (ipcResult.handled) {
      writeDebugLine(
        "msg.upload.ipc.done",
        {
          threadId,
          threadType: threadResolution.type === ThreadType.Group ? "group" : "user",
        },
        scope,
      );
      return ipcResult.response;
    }

    writeDebugLine(
      "msg.upload.ipc.fallback",
      {
        threadId,
        threadType: threadResolution.type === ThreadType.Group ? "group" : "user",
        reason: ipcResult.reason,
      },
      scope,
    );

    await ctx.ws.ensureUploadRoute("upload");

    return await ctx.ws.withUploads(api, async (uploadApi) => {
      const sendMessage = retrySendMethod(
        uploadApi.sendMessage.bind(uploadApi),
        scope,
        (payload, targetThreadId, targetThreadType) => ({
          kind: "msg.upload",
          threadId: targetThreadId,
          threadType: targetThreadType === ThreadType.Group ? "group" : "user",
          attachmentCount:
            payload && typeof payload === "object" && Array.isArray((payload as { attachments?: unknown[] }).attachments)
              ? (payload as { attachments: unknown[] }).attachments.length
              : undefined,
        }),
      );
      return sendMessage(
        {
          msg: input.message ?? "",
          attachments,
        },
        threadId,
        threadResolution.type,
      );
    });
  } finally {
    await downloaded.cleanup();
  }
}

export type MsgRecentInput = GroupFlag & { threadId: string; count?: string | number; source?: string };

export type MsgRecentResult = {
  threadId: string;
  threadType: "group" | "user";
  count: number;
  messages: unknown[];
};

export async function msgRecent(ctx: OpContext, input: MsgRecentInput): Promise<MsgRecentResult> {
  const { profile } = ctx;
  const api = await ctx.getApi();
  const { threadId } = input;
  const parsedCount = Number(input.count ?? "20");
  const count = Number.isFinite(parsedCount) ? Math.min(Math.max(Math.trunc(parsedCount), 1), 200) : 20;

  const threadType = input.group ? ThreadType.Group : ThreadType.User;
  const source = (input.source ?? "live").trim().toLowerCase();
  if (!["live", "db", "auto"].includes(source)) {
    throw badRequest("--source must be one of: live, db, auto");
  }

  let rows: unknown[] =
    source === "db" || source === "auto"
      ? await listRecentMessages({
          profile,
          threadId,
          threadType: input.group ? "group" : "user",
          count,
        })
      : [];

  if (source === "live" || (source === "auto" && rows.length === 0)) {
    const listener = await ctx.ws.historyListener(api);
    const messages = input.group
      ? await fetchRecentGroupMessagesViaApi(api, threadId, count, listener)
      : await fetchRecentUserMessagesViaListener(api, threadId, count, listener);
    rows = messages.map((message) => ({
      msgId: message.data.msgId,
      cliMsgId: message.data.cliMsgId,
      threadId: message.threadId || threadId,
      threadType: message.type === ThreadType.Group ? "group" : "user",
      senderId: message.data.uidFrom,
      senderName: message.data.dName ?? "",
      ts: message.data.ts,
      msgType: message.data.msgType,
      undo: {
        msgId: message.data.msgId,
        cliMsgId: message.data.cliMsgId,
        threadId: message.threadId || threadId,
        group: message.type === ThreadType.Group,
      },
      content: typeof message.data.content === "string" ? message.data.content : JSON.stringify(message.data.content),
    }));
  }

  return {
    threadId,
    threadType: threadType === ThreadType.Group ? "group" : "user",
    count: rows.length,
    messages: rows,
  };
}

export type MsgSinceInput = { ts: string | number; maxPages?: string | number };

export type MsgSinceResult = {
  messages: ListenMessagePayload[];
  complete: boolean;
  oldestTs: number | null;
  pages: Record<SinceStream, number>;
  stopReason: Record<SinceStream, SinceStopReason>;
};

/** Profiles with a `msg since` running in this process: one at a time per profile. */
const sinceRunning = new Set<string>();

function parseSinceTs(value: string | number | undefined): number {
  const text = typeof value === "number" ? String(value) : (value ?? "").trim();
  if (!/^\d{1,16}$/.test(text)) {
    throw badRequest("ts must be a Unix time in milliseconds (an integer).");
  }
  const ts = Number(text);
  if (!Number.isSafeInteger(ts)) {
    throw badRequest("ts must be a Unix time in milliseconds (an integer).");
  }
  return ts;
}

function parseSinceMaxPages(value: string | number | undefined): number {
  if (value === undefined || value === "") return SINCE_DEFAULT_MAX_PAGES;
  const text = String(value).trim();
  const pages = /^\d{1,6}$/.test(text) ? Number(text) : Number.NaN;
  if (!Number.isInteger(pages) || pages < 1 || pages > SINCE_MAX_PAGES_LIMIT) {
    throw badRequest(`maxPages must be an integer from 1 to ${SINCE_MAX_PAGES_LIMIT}.`);
  }
  return pages;
}

export function sinceMaxLookbackMs(): number {
  const raw = process.env.OPENZCA_SINCE_MAX_LOOKBACK_MS?.trim();
  if (!raw) return SINCE_DEFAULT_LOOKBACK_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : SINCE_DEFAULT_LOOKBACK_MS;
}

/** Validates `msg since` input without calling Zalo (the server checks it before queueing). */
export function validateMsgSinceInput(input: MsgSinceInput, now = Date.now()): { sinceMs: number; maxPages: number } {
  const sinceMs = parseSinceTs(input.ts);
  const maxPages = parseSinceMaxPages(input.maxPages);
  const lookback = sinceMaxLookbackMs();
  if (now - sinceMs > lookback) {
    throw badRequest(
      `ts is more than ${lookback} ms in the past (OPENZCA_SINCE_MAX_LOOKBACK_MS); ask for a later ts.`,
    );
  }
  return { sinceMs, maxPages };
}

/**
 * Every message (DMs and groups, own messages included) with ts >= input.ts, as the payloads
 * `listen --raw` emits, oldest first. Reads old_messages pages through ctx.ws (listen.sock when a
 * listener runs, otherwise a short WebSocket lease).
 */
export async function msgSince(ctx: OpContext, input: MsgSinceInput): Promise<MsgSinceResult> {
  const { sinceMs, maxPages } = validateMsgSinceInput(input);
  if (sinceRunning.has(ctx.profile)) {
    throw new OpError("conflict", `A \`msg since\` request already runs for profile "${ctx.profile}".`);
  }
  sinceRunning.add(ctx.profile);
  try {
    const api = await ctx.getApi();
    const selfId = String(api.getOwnId() ?? "");
    const listener = await ctx.ws.historyListener(api);
    let crawl;
    try {
      crawl = await crawlMessagesSince(listener, { sinceMs, maxPages, selfId });
    } catch (error) {
      if (error instanceof OpError) throw error;
      throw new OpError(
        "zalo_error",
        `Reading message history failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const resolveStickerUrl = createStickerUrlResolver((id) => api.getStickersDetail(id));
    const messages = await buildSincePayloads(crawl.messages, { resolveStickerUrl });
    writeDebugLine(
      "msg.since.done",
      { profile: ctx.profile, sinceMs, maxPages, pages: crawl.pages, stopReason: crawl.stopReason, count: messages.length },
      ctx.scope,
    );
    return {
      messages,
      complete: isSinceComplete(crawl.stopReason),
      oldestTs: crawl.oldestTs,
      pages: crawl.pages,
      stopReason: crawl.stopReason,
    };
  } finally {
    sinceRunning.delete(ctx.profile);
  }
}

export async function msgPin(ctx: OpContext, input: GroupFlag & { threadId: string; pinned: boolean }): Promise<unknown> {
  const api = await ctx.getApi();
  const type = asThreadType(input.group);
  const response = await api.setPinnedConversations(input.pinned, input.threadId, type);
  return {
    threadId: input.threadId,
    threadType: type === ThreadType.Group ? "group" : "user",
    pinned: input.pinned,
    response,
  };
}

export async function msgListPins(ctx: OpContext): Promise<{ conversations: string[] }> {
  const api = await ctx.getApi();
  return api.getPinConversations();
}

export async function msgMemberInfo(ctx: OpContext, input: { userId: string }): Promise<Record<string, unknown>> {
  const api = await ctx.getApi();
  return (await api.getUserInfo(input.userId)) as unknown as Record<string, unknown>;
}

/** Text-mode view of `msg member-info` (the CLI without --json). */
export function summarizeMemberInfo(userId: string, response: Record<string, unknown>): Record<string, unknown> {
  const profiles = (response.changed_profiles ?? {}) as Record<string, Record<string, unknown>>;
  const matchedProfile = profiles[userId] ?? profiles[`${userId}_0`] ?? Object.values(profiles)[0] ?? null;
  return {
    userId,
    found: Boolean(matchedProfile),
    profile: matchedProfile,
  };
}
