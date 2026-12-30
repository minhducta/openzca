/**
 * What Zalo's servers do after a login: session, API answers with their encryption, and the WebSocket on a
 * local port, with a fake phone behind it. The real zca-js talks to it.
 */
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import type { FakePhone } from "./fake-phone.ts";
import { createStubZalo, type Reply, type Seen, type StubOptions } from "./stub-zalo.ts";

const APIS = new URL("../../vendor/zca-js/dist/apis/", import.meta.url);
/** zca-js looks every service up when it starts. */
const SERVICES = new Set(
  readdirSync(APIS)
    .filter((name) => name.endsWith(".js"))
    .flatMap((name) => [...readFileSync(new URL(name, APIS), "utf8").matchAll(/zpwServiceMap\.(\w+)/g)].map((m) => m[1]!)),
);

const encrypt = (key: Buffer, value: unknown) => {
  const cipher = createCipheriv(`aes-${key.length * 8}-cbc` as "aes-256-cbc", key, Buffer.alloc(16));
  return Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]).toString("base64");
};
/** The key zca-js derives for getLoginInfo, from what it sends along. */
function loginKey(url: URL): Buffer {
  const [zcid, ext] = [url.searchParams.get("zcid")!, url.searchParams.get("zcid_ext")!];
  const every = (text: string, odd: number) => [...text].filter((_, i) => i % 2 === odd);
  const md5 = createHash("md5").update(ext).digest("hex").toUpperCase();
  return Buffer.from(
    [...every(md5, 0).slice(0, 8), ...every(zcid, 0).slice(0, 12), ...every(zcid, 1).reverse().slice(0, 12)].join(""),
  );
}

export type RawMessage = Record<string, unknown> & { msgId: string; ts: string | number };
export type AccountOptions = StubOptions & {
  uid: string;
  phone: FakePhone;
  /** Real ids for the noised ids of the sync protocol. */
  ids?: Record<string, string>;
  names?: Record<string, string>;
  /** The offer of the phone, on 601/0 when it connects or in a control queue when asked. */
  offer?: { on: "601" | "603_1" | "603_0"; data: Record<string, unknown>; ts?: number };
  /** What `old_messages` still has, newest first, one array per page. */
  old?: { direct?: RawMessage[][]; group?: RawMessage[][] };
  fails?: "checksession" | "userinfo" | "login" | "socket" | "ids";
};

export async function createStubAccount(options: AccountOptions) {
  const { uid, phone, ids = {}, names = {}, old = {} } = options;
  const secret = randomBytes(32);
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((resolve) => server.once("listening", resolve));
  const port = (server.address() as AddressInfo).port;
  const sockets = new Set<WebSocket>();
  const frames: { cmd: number; subCmd: number; data: Record<string, any> }[] = [];

  const send = (socket: WebSocket, cmd: number, subCmd: number, payload: unknown) => {
    const header = Buffer.alloc(4);
    header[0] = 1;
    header.writeUInt16LE(cmd, 1);
    header[3] = subCmd;
    socket.send(Buffer.concat([header, Buffer.from(JSON.stringify(payload))]));
  };
  const event = (data: unknown) => ({ error_code: 0, encrypt: 0, data: JSON.stringify({ error_code: 0, data }) });
  const push = (cmd: number, subCmd: number, data: unknown) => sockets.forEach((s) => send(s, cmd, subCmd, event(data)));
  const offerControl = () =>
    options.offer && [
      { content: { act_type: "transfer_sync2", act: "transfer_after_login", ts: options.offer.ts ?? Date.now(), data: options.offer.data } },
    ];

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    if (options.fails === "socket") return socket.close(1000);
    send(socket, 1, 1, { key: randomBytes(16).toString("base64") });
    if (options.offer?.on === "601") setTimeout(() => push(601, 0, { controls: offerControl() }), 5);
    socket.on("message", (raw: Buffer) => {
      const [cmd, subCmd] = [raw.readUInt16LE(1), raw[3]!];
      const message = JSON.parse(raw.subarray(4).toString("utf8"));
      frames.push({ cmd, subCmd, data: message });
      if (cmd === 590 || cmd === 591) {
        let err = 0;
        if (cmd === 591) phone.dispose(message.data);
        else ({ err } = phone.request(message.data, (act, data) => push(601, 0, { controls: [{ content: { act_type: "transfer_sync2", act, data } }] })));
        send(socket, cmd, subCmd, event({ reqId: message.reqId, err }));
      } else if (cmd === 603) {
        const found = options.offer?.on === `603_${subCmd}` ? offerControl() : [];
        send(socket, cmd, subCmd, event({ controls: found, more: 0, lastActionId: "0" }));
      } else if (cmd === 510 || cmd === 511) {
        const pages = (cmd === 510 ? old.direct : old.group) ?? [];
        const at = message.lastId === null ? 0 : pages.findIndex((page) => page.some((m) => m.msgId === message.lastId)) + 1;
        send(socket, cmd, subCmd, event({ [cmd === 510 ? "msgs" : "groupMsgs"]: pages[at] ?? [] }));
      }
    });
  });

  const encrypted = (data: unknown): Reply => ({
    body: JSON.stringify({ error_code: 0, data: encrypt(secret, { error_code: 0, data }) }),
  });
  function account(seen: Seen, session: string | undefined): Reply | undefined {
    const url = new URL(seen.url);
    if (!session && url.host !== "files.example" && url.host !== "photos.example") return { status: 403, body: "{}" };
    switch (`${url.host}${url.pathname}`) {
      case "id.zalo.me/account/checksession":
        if (options.fails === "checksession") throw new TypeError("fetch failed");
        return { headers: [["set-cookie", "zpw_sek=secret; Domain=.zalo.me; Path=/; Secure; HttpOnly"]], body: "" };
      case "jr.chat.zalo.me/jr/userinfo":
        return { body: JSON.stringify({ error_code: 0, data: { logged: options.fails !== "userinfo", info: { name: "x" } } }) };
      case "wpa.chat.zalo.me/api/login/getServerInfo":
        return {
          body: JSON.stringify({
            data: {
              setttings: {
                features: {
                  socket: {
                    ping_interval: 20_000,
                    close_and_retry_codes: [1006, 1011],
                    rotate_error_codes: [],
                    retries: { "1006": { max: 5, times: [10] }, "1011": { max: 5, times: [10] } },
                  },
                },
              },
              extra_ver: { phonebook: 0 },
            },
          }),
        };
      case "wpa.chat.zalo.me/api/login/getLoginInfo": {
        if (options.fails === "login") return { status: 500, body: "" };
        const data = {
          uid,
          zpw_enk: secret.toString("base64"),
          zpw_ws: [`ws://127.0.0.1:${port}/`],
          zpw_service_map_v3: Object.fromEntries([...SERVICES].map((name) => [name, [`https://${name}.chat.zalo.me`]])),
        };
        return { body: JSON.stringify({ error_code: 0, data: encodeURIComponent(encrypt(loginKey(url), { error_code: 0, data })) }) };
      }
      case "profile.chat.zalo.me/api/gid/decrypt":
        return options.fails === "ids" ? { status: 500, body: "" } : encrypted({ data: ids });
      case "profile.chat.zalo.me/api/social/friend/getprofiles/v2":
        return encrypted({ changed_profiles: Object.fromEntries(Object.entries(names).map(([id, displayName]) => [`${id}_0`, { displayName }])) });
      case "group.chat.zalo.me/api/group/getmg-v2":
        return encrypted({ gridInfoMap: Object.fromEntries(Object.entries(names).map(([id, name]) => [id, { name }])) });
      default:
        return undefined;
    }
  }

  const stub = createStubZalo({ ...options, account });
  return {
    stub,
    frames,
    push,
    sockets,
    /** A dropped connection, as the network does it. */
    drop: () => sockets.forEach((socket) => socket.terminate()),
    /** Zalo ends the connection for another session. */
    kick: () => sockets.forEach((socket) => socket.close(3003, "KICKOUT")),
    /** Everything the harness asks for goes here. */
    fetch: (async (url: unknown, init?: RequestInit) =>
      new URL(String(url)).host === "files.example" ? phone.fetch(url as string, init) : stub.fetch(url as string, init)) as typeof fetch,
    async close() {
      sockets.forEach((socket) => socket.terminate());
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
export type StubAccount = Awaited<ReturnType<typeof createStubAccount>>;
