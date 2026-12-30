/**
 * Part B only: finish the login the phone agreed to, and offer the few calls the trial needs. The full `api`
 * object of zca-js, which can send messages, never leaves this file (guard 3).
 */
import type { ControlChannel, ControlFrame } from "./key.ts";
import type { Chat, SyncedConversation, ZcaMessage } from "./history.ts";
import { CLIENT_HINTS } from "./login.ts";
import { logoutSession, type LogoutResult } from "./logout.ts";
import type { Egress } from "./net.ts";
import type { SyncListener } from "./sync.ts";
import { decodeEventData, generateZaloUUID, request, Zalo, type ContextBase, type ContextSession, type Listener } from "./zca.ts";

const REQUEST_LIMIT_MS = 30_000;
const CHECK_SESSION = "https://id.zalo.me/account/checksession?continue=https%3A%2F%2Fchat.zalo.me%2Findex.html";

export const OPEN_OUTCOMES = ["ok", "hub_account", "failed", "stopped"] as const;
export const OPEN_ERRORS = ["checksession", "userinfo", "login", "socket"] as const;
export type OpenError = (typeof OPEN_ERRORS)[number];

export type ListenerStats = {
  connectedAt: number | null;
  drops: number;
  /** Close codes, in order. */
  codes: number[];
  errors: number;
  /** Closed for good, not by the harness. */
  ended: boolean;
};

export type Session = ControlChannel & {
  uid: string;
  ctx: ContextSession;
  listener: SyncListener;
  resolveIds(ids: string[]): Promise<Record<string, string>>;
  /** Names to show on the page, by thread id. */
  names(conversations: readonly SyncedConversation[]): Promise<Map<string, string>>;
  /** Messages as they arrive, the account's own included. */
  onMessage(handler: (message: ZcaMessage, chat: Chat) => void): void;
  /** One page of what Zalo's servers still hold, newest first. null: no answer in time. */
  oldMessages(chat: Chat, lastId: string | null, timeoutMs: number): Promise<ZcaMessage[] | null>;
  stats: ListenerStats;
  /** Ends the session at Zalo and stops the listener, also when the first fails. */
  close(): Promise<LogoutResult>;
};

export type OpenResult =
  | { outcome: "ok"; session: Session }
  | { outcome: "hub_account" | "failed" | "stopped"; error: OpenError | null; logout: LogoutResult };

class OpenFailure extends Error {
  code: OpenError;
  constructor(code: OpenError) {
    super(code);
    this.code = code;
  }
}

/** The address comes out of an answer of Zalo; anything else than Zalo's own login host is not followed. */
const sessionUrl = (url: string | null) =>
  url && URL.canParse(url) && new URL(url).origin === "https://id.zalo.me" ? url : CHECK_SESSION;

/** Header for header the last two requests of `loginQR` at the pin; tests/session.test.ts compares them. */
async function finishLogin(ctx: ContextBase, confirmUrl: string | null, limit: () => AbortSignal) {
  const answer = await request(ctx, sessionUrl(confirmUrl), {
    method: "GET",
    signal: limit(),
    redirect: "manual",
    headers: {
      ...CLIENT_HINTS,
      accept:
        "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7",
      priority: "u=0, i",
      "sec-fetch-dest": "document",
      "sec-fetch-mode": "navigate",
      "sec-fetch-site": "same-origin",
      "upgrade-insecure-requests": "1",
      Referer: "https://id.zalo.me/account?continue=https%3A%2F%2Fchat.zalo.me%2F",
    },
  }).catch(() => null);
  if (!answer) throw new OpenFailure("checksession");

  const info = await request(ctx, "https://jr.chat.zalo.me/jr/userinfo", {
    method: "GET",
    signal: limit(),
    headers: {
      ...CLIENT_HINTS,
      accept: "*/*",
      priority: "u=1, i",
      "sec-fetch-dest": "empty",
      "sec-fetch-mode": "cors",
      "sec-fetch-site": "same-site",
      Referer: "https://chat.zalo.me/",
    },
  })
    .then((response) => response.json())
    .catch(() => null);
  if (info?.data?.logged !== true) throw new OpenFailure("userinfo");
}

/** zca-js only passes on the control events it knows; the queues 603/* are read from the socket itself. */
function tapControls(listener: Listener, emit: (frame: ControlFrame) => void) {
  let cipherKey: string | undefined;
  listener.on("cipher_key", (key) => (cipherKey = key));
  listener.on("connected", () => {
    const socket = (listener as unknown as { ws: WebSocket | null }).ws;
    socket?.addEventListener("message", ({ data }: { data: unknown }) => {
      if (!Buffer.isBuffer(data) || data.length < 5) return;
      const cmd = data.readUInt16LE(1);
      if (cmd !== 601 && cmd !== 603) return;
      const queue = `${cmd}_${data[3]}`;
      void (async () => {
        const event = await decodeEventData(JSON.parse(data.subarray(4).toString("utf8")), cipherKey);
        emit({ queue, body: event?.data ?? {} });
      })().catch(() => {}); // a frame that cannot be read is one without an offer
    });
  });
}

/** zca-js throws while the socket reconnects. The caller waits for an answer anyway, and gets none. */
function whenOpen(send: () => void) {
  try {
    send();
  } catch {
    // no answer
  }
}

export type OpenOptions = {
  /** Stops the login, and later every call of the session but its logout. */
  signal: AbortSignal;
  /** The context of the scan, with the cookies of the confirm. */
  ctx: ContextBase;
  confirmUrl: string | null;
  egress: Egress;
  isHubUid: (uid: string) => boolean;
  /** Until the socket is up and has its key. */
  connectMs?: number;
};

export async function openSession(options: OpenOptions): Promise<OpenResult> {
  const { ctx, egress, signal } = options;
  let current: ContextBase = ctx;
  let listener: Listener | null = null;

  const giveUp = async (outcome: "hub_account" | "failed" | "stopped", error: OpenError | null): Promise<OpenResult> => {
    const logout = await logoutSession(current);
    listener?.stop();
    return { outcome, error, logout };
  };

  // A stop ends every request but those of the logout, which bring their own limit.
  const limit = () => AbortSignal.any([signal, AbortSignal.timeout(REQUEST_LIMIT_MS)]);

  try {
    if (signal.aborted) return await giveUp("stopped", null);
    await finishLogin(ctx, options.confirmUrl, limit);
    if (signal.aborted) return await giveUp("stopped", null);

    const limited = ((url: string, init?: RequestInit) =>
      egress.fetch(url, {
        ...init,
        signal: init?.signal ?? limit(),
      })) as typeof fetch;
    const zalo = new Zalo({
      selfListen: true,
      checkUpdate: false,
      logging: false,
      polyfill: limited,
      agent: egress.agent as never,
    });
    const api = await zalo
      .login({
        cookie: ctx.cookie!.toJSON()!.cookies,
        imei: generateZaloUUID(ctx.userAgent!),
        userAgent: ctx.userAgent!,
      })
      .catch(() => {
        throw new OpenFailure("login");
      });
    const session = api.getContext() as ContextSession;
    current = session;
    // Before the socket and before any sync request.
    if (options.isHubUid(String(session.uid))) return await giveUp("hub_account", null);
    if (signal.aborted) return await giveUp("stopped", null);

    const live = api.listener;
    listener = live;
    const stats: ListenerStats = { connectedAt: null, drops: 0, codes: [], errors: 0, ended: false };
    let closing = false;
    // Without a handler an "error" event would end the process.
    live.on("error", () => stats.errors++);
    live.on("disconnected", (code) => {
      if (closing) return;
      stats.drops++;
      if (stats.codes.length < 20) stats.codes.push(Number(code));
    });
    live.on("closed", () => (stats.ended = !closing));

    const controls = new Set<(frame: ControlFrame) => void>();
    tapControls(live, (frame) => [...controls].forEach((handler) => handler(frame)));

    const ready = await new Promise<boolean>((resolve) => {
      const done = (ok: boolean) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
        resolve(ok);
      };
      const stop = () => done(false);
      const timer = setTimeout(stop, options.connectMs ?? REQUEST_LIMIT_MS);
      signal.addEventListener("abort", stop);
      live.once("cipher_key", () => done(true));
      live.once("closed", stop);
      live.start({ retryOnClose: true });
    });
    if (signal.aborted) return await giveUp("stopped", null);
    if (!ready) return await giveUp("failed", "socket");
    stats.connectedAt = Date.now();

    let requests = 0;
    let closed: Promise<LogoutResult> | null = null;
    return {
      outcome: "ok",
      session: {
        uid: String(session.uid),
        ctx: session,
        listener: live,
        stats,
        onControls(handler) {
          controls.add(handler);
          return () => void controls.delete(handler);
        },
        pullControls(subCmd, lastId) {
          const data = { first: lastId === null, reqId: `trial_${++requests}`, lastId, preIds: [] };
          whenOpen(() => live.sendWs({ version: 1, cmd: 603, subCmd, data }, false));
        },
        async resolveIds(ids) {
          return (await api.decryptGlobalID(ids)).data ?? {};
        },
        async names(conversations) {
          const names = new Map<string, string>();
          const idsOf = (chat: Chat) => conversations.filter((c) => c.chat === chat && c.threadId).map((c) => c.threadId!);
          const [users, groups] = [idsOf("direct"), idsOf("group")];
          if (users.length > 0) {
            const { changed_profiles: profiles = {} } = await api.getUserInfo(users);
            for (const id of users) {
              const profile = profiles[id] ?? profiles[`${id}_0`];
              const name = profile?.displayName || profile?.zaloName;
              if (name) names.set(id, name);
            }
          }
          if (groups.length > 0) {
            const { gridInfoMap = {} } = await api.getGroupInfo(groups);
            for (const id of groups) if (gridInfoMap[id]?.name) names.set(id, gridInfoMap[id].name);
          }
          return names;
        },
        onMessage(handler) {
          live.on("message", (message) => handler(message as unknown as ZcaMessage, message.type === 1 ? "group" : "direct"));
          live.on("undo", (undo) => handler(undo as unknown as ZcaMessage, undo.isGroup ? "group" : "direct"));
        },
        oldMessages(chat, lastId, timeoutMs) {
          const type = chat === "group" ? 1 : 0;
          return new Promise((resolve) => {
            const finish = (page: ZcaMessage[] | null) => {
              clearTimeout(timer);
              live.off("old_messages", onPage);
              resolve(page);
            };
            const onPage = (page: unknown[], pageType: number) => pageType === type && finish(page as ZcaMessage[]);
            const timer = setTimeout(() => finish(null), timeoutMs);
            live.on("old_messages", onPage);
            whenOpen(() => live.requestOldMessages(type as never, lastId));
          });
        },
        close() {
          closed ??= (async () => {
            closing = true;
            try {
              return await logoutSession(session);
            } finally {
              live.stop();
              live.removeAllListeners();
              live.on("error", () => {});
              controls.clear();
            }
          })();
          return closed;
        },
      },
    };
  } catch (error) {
    // zca-js errors can hold a whole answer of Zalo: only our own code goes on.
    return giveUp(signal.aborted ? "stopped" : "failed", error instanceof OpenFailure ? error.code : "login");
  }
}
