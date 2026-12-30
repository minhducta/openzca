/** The few parts of the pinned zca-js build that part A uses. Nothing here logs in or sends a message. */
import { createContext, type ContextBase } from "../vendor/zca-js/dist/context.js";
import { request } from "../vendor/zca-js/dist/utils.js";
import { loadZProto } from "../vendor/zca-js/dist/sync/zproto.js";
import type { Egress } from "./net.ts";

export { loadZProto, request };
export type { ContextBase };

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
