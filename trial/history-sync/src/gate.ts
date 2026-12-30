/**
 * The only container with a way out. Inwards it forwards the page's port to the harness; outwards it is an
 * HTTP CONNECT proxy to public addresses on port 443. It resolves the name itself and connects to the
 * address it checked, so a name cannot change its answer in between. TLS stays end to end.
 */
import { lookup } from "node:dns/promises";
import { createServer as createHttpServer } from "node:http";
import { connect as tcpConnect, createServer, isIP, type Server, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { isPublicAddress } from "./addresses.ts";

const CONNECT_TIMEOUT_MS = 10_000;
/** A waiting long poll or an idle WebSocket is quiet for less than this. */
const IDLE_TIMEOUT_MS = 10 * 60_000;
const MAX_TUNNELS = 64;

export type GateLog = (line: { event: "connect"; host: string; ok: boolean; reason?: RefuseReason }) => void;
export type RefuseReason = "bad_target" | "port" | "dns" | "address" | "unreachable" | "busy" | "client";

export type ProxyOptions = {
  log: GateLog;
  /** Only the harness may use the proxy: the gate also has a leg on the outer network. */
  allowClient: (address: string) => Promise<boolean>;
  resolve?: (host: string) => Promise<string[]>;
  connect?: (address: string, port: number) => Socket;
};

const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i;

export function parseTarget(target: string): { host: string; port: number } | null {
  const match = /^(?:\[([0-9a-fA-F:.]+)\]|([^:[\]]+)):(\d{1,5})$/.exec(target);
  if (!match) return null;
  const host = match[1] ?? match[2]!;
  if (match[1] ? isIP(host) !== 6 : !HOST.test(host)) return null;
  return { host: host.toLowerCase(), port: Number(match[3]) };
}

const resolveAll = async (host: string) => (await lookup(host, { all: true, verbatim: false })).map((a) => a.address);

export function createProxy(options: ProxyOptions): Server {
  const { log, allowClient, resolve = resolveAll } = options;
  const connect = options.connect ?? ((host, port) => tcpConnect({ host, port }));
  let tunnels = 0;

  const server = createHttpServer((_req, res) => {
    res.writeHead(405, { Connection: "close" }).end();
  });

  server.on("connect", (req, client: Duplex, head: Buffer) => {
    client.on("error", () => client.destroy());
    void open(req.url ?? "", (req.socket as Socket).remoteAddress ?? "", client, head);
  });

  async function open(rawTarget: string, from: string, client: Duplex, head: Buffer) {
    const target = parseTarget(rawTarget);
    const host = target?.host ?? "-";
    const refuse = (reason: RefuseReason, status = "403 Forbidden") => {
      log({ event: "connect", host, ok: false, reason });
      client.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    };

    if (!(await allowClient(from).catch(() => false))) return refuse("client");
    if (!target) return refuse("bad_target");
    if (target.port !== 443) return refuse("port");
    if (tunnels >= MAX_TUNNELS) return refuse("busy", "503 Service Unavailable");

    let addresses: string[];
    try {
      addresses = isIP(host) ? [host] : await resolve(host);
    } catch {
      return refuse("dns", "502 Bad Gateway");
    }
    // One private address among public ones is already a reason to refuse the name.
    if (addresses.length === 0 || !addresses.every(isPublicAddress)) return refuse("address");

    if (client.destroyed) return;
    tunnels++;
    client.once("close", () => tunnels--);
    for (const address of addresses) {
      const upstream = await dial(address, target.port);
      if (!upstream) continue;
      if (client.destroyed) return void upstream.destroy();
      log({ event: "connect", host, ok: true });
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      join(client, upstream);
      return;
    }
    refuse("unreachable", "502 Bad Gateway");
  }

  function dial(address: string, port: number): Promise<Socket | null> {
    return new Promise((done) => {
      const socket = connect(address, port);
      const timer = setTimeout(() => socket.destroy(new Error("timeout")), CONNECT_TIMEOUT_MS);
      const fail = () => {
        clearTimeout(timer);
        done(null);
      };
      socket.once("error", fail);
      socket.once("connect", () => {
        clearTimeout(timer);
        socket.off("error", fail);
        done(socket);
      });
    });
  }

  return server;
}

function join(a: Duplex, b: Socket) {
  const close = () => {
    a.destroy();
    b.destroy();
  };
  for (const side of [a, b]) {
    side.on("error", close);
    side.on("close", close);
  }
  b.setTimeout(IDLE_TIMEOUT_MS, close);
  a.pipe(b).pipe(a);
}

/** Plain TCP: the harness sees the request exactly as the reverse proxy sent it. */
export function createForwarder(host: string, port: number): Server {
  const server = createServer((client) => {
    client.on("error", () => client.destroy());
    const upstream = tcpConnect({ host, port });
    join(client, upstream);
  });
  server.maxConnections = 200;
  return server;
}
