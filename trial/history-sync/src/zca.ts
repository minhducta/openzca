/** The few parts of the pinned zca-js build that the harness uses. Nothing here sends a message. */
import type { Listener } from "../vendor/zca-js/dist/apis/listen.js";
import { createContext, type ContextBase, type ContextSession } from "../vendor/zca-js/dist/context.js";
import { decodeConversationChunk, decodeMessageChunk } from "../vendor/zca-js/dist/sync/proto.js";
import { runSyncSession, SyncDeviceStatus, SyncTaskPriority } from "../vendor/zca-js/dist/sync/session.js";
import { loadZProto, type ZProto } from "../vendor/zca-js/dist/sync/zproto.js";
import { decodeEventData, generateZaloUUID, request } from "../vendor/zca-js/dist/utils.js";
import { Zalo } from "../vendor/zca-js/dist/zalo.js";
import type { Egress } from "./net.ts";

export {
  decodeConversationChunk,
  decodeEventData,
  decodeMessageChunk,
  generateZaloUUID,
  loadZProto,
  request,
  runSyncSession,
  SyncDeviceStatus,
  SyncTaskPriority,
  Zalo,
};
export type { ContextBase, ContextSession, Listener, ZProto };

/** A request context: its own empty cookie jar, no logging, no update check, all traffic through `egress`. */
export function newContext(egress: Egress, userAgent: string): ContextBase {
  const ctx = createContext();
  ctx.userAgent = userAgent;
  ctx.options.logging = false;
  ctx.options.checkUpdate = false;
  ctx.options.polyfill = egress.fetch;
  ctx.options.agent = egress.agent;
  return ctx;
}
