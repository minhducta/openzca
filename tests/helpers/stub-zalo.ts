// Stand-in for Zalo's login servers and its WebSocket, for the real zca-js code. Nothing leaves the machine: the
// tests replace `globalThis.fetch` by `stub.fetch`, and an address the stub does not know is an error.
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";

export type Seen = { method: string; url: string; headers: Record<string, string>; body: string };
type PhoneAnswer = Record<string, unknown>;

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const APIS = new URL("../../vendor/zca-js/src/apis/", import.meta.url);
/** zca-js looks every service up when it starts. */
const SERVICES = new Set(
  readdirSync(APIS).flatMap((name) =>
    [...readFileSync(new URL(name, APIS), "utf8").matchAll(/zpwServiceMap\.(\w+)/g)].map((m) => m[1]!),
  ),
);

const encrypt = (key: Buffer, value: unknown) => {
  const cipher = createCipheriv(`aes-${key.length * 8}-cbc`, key, Buffer.alloc(16));
  return Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]).toString("base64");
};

/** The key zca-js derives for getLoginInfo, from what it sends along. */
function loginKey(url: URL): Buffer {
  const zcid = url.searchParams.get("zcid")!;
  const every = (text: string, odd: number) => [...text].filter((_, i) => i % 2 === odd);
  const md5 = createHash("md5").update(url.searchParams.get("zcid_ext")!).digest("hex").toUpperCase();
  return Buffer.from(
    [...every(md5, 0).slice(0, 8), ...every(zcid, 0).slice(0, 12), ...every(zcid, 1).reverse().slice(0, 12)].join(""),
  );
}

export function createStubZalo(options: { wsUrl?: string } = {}) {
  const requests: Seen[] = [];
  const queues: Record<"scan" | "confirm", PhoneAnswer[]> = { scan: [], confirm: [] };
  const secret = Buffer.alloc(32, 7);

  const json = (value: unknown, headers: [string, string][] = []) =>
    new Response(JSON.stringify(value), { headers: [["content-type", "application/json"], ...headers] });
  const poll = async (queue: "scan" | "confirm") => {
    if (queues[queue].length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    return queues[queue].shift() ?? { error_code: 8, error_message: "not yet", data: null };
  };

  async function answer(seen: Seen): Promise<Response> {
    const url = new URL(seen.url);
    switch (`${seen.method} ${url.host}${url.pathname}`) {
      case "GET registry.npmjs.org/zca-js": // zca-js' own update check, as with 2.2.0
        return json({ "dist-tags": { latest: "2.2.0" } });
      case "GET id.zalo.me/account":
        return new Response('<script src="https://stc-zlogin.zdn.vn/main-9.8.7.js"></script>', {
          headers: [["set-cookie", "zlogin=page; Domain=id.zalo.me; Path=/; Secure"]],
        });
      case "POST id.zalo.me/account/logininfo":
      case "POST id.zalo.me/account/verify-client":
        return json({ error_code: 0, data: {} });
      case "POST id.zalo.me/account/authen/qr/generate":
        return json({
          error_code: 0,
          data: {
            code: "code-1",
            image: `data:image/png;base64,${PNG}`,
            token: "token-1",
            options: { enabledCheckOCR: false, enabledMultiLayer: false },
          },
        });
      case "POST id.zalo.me/account/authen/qr/waiting-scan":
        return json(await poll("scan"));
      case "POST id.zalo.me/account/authen/qr/waiting-confirm": {
        const reply = await poll("confirm");
        return json(
          reply,
          reply.error_code === 0 ? [["set-cookie", "zpsid=fake; Domain=.zalo.me; Path=/; Secure; HttpOnly"]] : [],
        );
      }
      case "GET id.zalo.me/account/checksession":
        return new Response("", {
          headers: [["set-cookie", "zpw_sek=fake; Domain=.zalo.me; Path=/; Secure; HttpOnly"]],
        });
      case "GET jr.chat.zalo.me/jr/userinfo":
        return json({ error_code: 0, data: { logged: true, info: { name: "Fake", avatar: "" } } });
      case "GET wpa.chat.zalo.me/api/login/getServerInfo": {
        const retries = { "1006": { max: 0, times: [10] } };
        const socket = { ping_interval: 20_000, close_and_retry_codes: [], rotate_error_codes: [], retries };
        return json({ data: { setttings: { features: { socket } }, extra_ver: { phonebook: 0 } } });
      }
      case "GET wpa.chat.zalo.me/api/login/getLoginInfo": {
        const data = {
          uid: "100000000000000001",
          zpw_enk: secret.toString("base64"),
          zpw_ws: [options.wsUrl ?? "ws://127.0.0.1:9/"],
          zpw_service_map_v3: Object.fromEntries([...SERVICES].map((name) => [name, [`https://${name}.chat.zalo.me`]])),
        };
        return json({ error_code: 0, data: encodeURIComponent(encrypt(loginKey(url), { error_code: 0, data })) });
      }
      default:
        throw new Error(`the stub does not know ${seen.method} ${url.host}${url.pathname}`);
    }
  }

  const stubFetch = async (input: unknown, init: RequestInit = {}): Promise<Response> => {
    init.signal?.throwIfAborted();
    const seen: Seen = {
      method: init.method ?? "GET",
      url: String(input),
      headers: Object.fromEntries(new Headers(init.headers)),
      body: init.body ? String(init.body) : "",
    };
    requests.push(seen);
    return answer(seen);
  };

  return {
    fetch: stubFetch as typeof fetch,
    requests,
    paths: () => requests.map((r) => `${r.method} ${new URL(r.url).host}${new URL(r.url).pathname}`),
    phone: {
      scan: () => queues.scan.push({ error_code: 0, data: { display_name: "Fake Scanner", avatar: "" } }),
      confirm: () => queues.confirm.push({ error_code: 0, data: {} }),
    },
  };
}
export type StubZalo = ReturnType<typeof createStubZalo>;

/**
 * Zalo's WebSocket on a local port: sends the cipher key, then whatever the test pushes. `answer` gets the frames that
 * carry a request id and returns the data of the reply.
 */
export async function createStubSocket(answer?: (cmd: number, data: Record<string, unknown>) => Record<string, unknown>) {
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((resolve) => server.once("listening", resolve));
  const sockets = new Set<WebSocket>();
  const send = (socket: WebSocket, cmd: number, subCmd: number, payload: unknown) => {
    const header = Buffer.alloc(4);
    header[0] = 1;
    header.writeUInt16LE(cmd, 1);
    header[3] = subCmd;
    socket.send(Buffer.concat([header, Buffer.from(JSON.stringify(payload))]));
  };
  server.on("connection", (socket) => {
    sockets.add(socket);
    send(socket, 1, 1, { key: randomBytes(16).toString("base64") });
    socket.on("message", (raw: Buffer) => {
      const { data, reqId } = JSON.parse(raw.subarray(4).toString()) as { data: Record<string, unknown>; reqId?: string };
      const cmd = raw.readUInt16LE(1);
      if (!answer || !reqId) return;
      send(socket, cmd, 0, { error_code: 0, encrypt: 0, data: JSON.stringify({ error_code: 0, data: { ...answer(cmd, data), reqId } }) });
    });
  });
  return {
    url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/`,
    push: (cmd: number, subCmd: number, data: unknown) =>
      sockets.forEach((socket) =>
        send(socket, cmd, subCmd, { error_code: 0, encrypt: 0, data: JSON.stringify({ error_code: 0, data }) }),
      ),
    async close() {
      sockets.forEach((socket) => socket.terminate());
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
