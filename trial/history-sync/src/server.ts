/** The page and its two calls. Everything but the pairing screen needs the approved browser. */
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { isIP } from "node:net";
import type { Pairing } from "./pairing.ts";
import { createRateLimit } from "./rate-limit.ts";
import { ActionRefused } from "./setup.ts";

const COOKIE = "__Host-trial";
/** The page is open for at most seven days. */
const COOKIE_MAX_AGE_S = 7 * 24 * 3600;
const MAX_BODY = 4_096;

const HEADERS = {
  "Cache-Control": "no-store",
  // The avatar is an https image of Zalo's; nothing else comes from outside.
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: https:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex, nofollow",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
};

const asset = (name: string, type: string) => ({
  type,
  body: readFileSync(new URL(`../public/${name}`, import.meta.url)),
});
const ASSETS: Record<string, { type: string; body: Buffer }> = {
  "/": asset("index.html", "text/html; charset=utf-8"),
  "/app.js": asset("app.js", "text/javascript; charset=utf-8"),
  "/view.js": asset("view.js", "text/javascript; charset=utf-8"),
  "/ui.js": asset("ui.js", "text/javascript; charset=utf-8"),
  "/view-b.js": asset("view-b.js", "text/javascript; charset=utf-8"),
  "/style.css": asset("style.css", "text/css; charset=utf-8"),
};

export type ServerOptions = {
  /** Part A (trial.ts) or part B (trial-b.ts). */
  trial: { act(input: Record<string, unknown>): void; view(): object };
  pairing: Pairing;
  /** `https://…` of the page. State-changing calls from any other origin are refused. */
  publicOrigin: string;
  /** Header in which the reverse proxy puts the visitor's address, overwriting what the visitor sent. */
  clientIpHeader: string | null;
  limits?: { requestsPerMinute: number; pairingsPer10Minutes: number };
};

class HttpError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

function cookieOf(req: IncomingMessage): string | null {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [name, value] = part.trim().split("=", 2);
    if (name === COOKIE && value && /^[A-Za-z0-9_-]{43}$/.test(value)) return value;
  }
  return null;
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (!/^application\/json\b/.test(req.headers["content-type"] ?? "")) throw new HttpError(415, "bad_request");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, "bad_request");
    chunks.push(chunk as Buffer);
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // refused below
  }
  throw new HttpError(400, "bad_request");
}

export function createPageServer(options: ServerOptions) {
  const { trial, pairing, publicOrigin, clientIpHeader } = options;
  const limits = options.limits ?? { requestsPerMinute: 240, pairingsPer10Minutes: 5 };
  const allowRequest = createRateLimit(limits.requestsPerMinute, 60_000);
  const allowPairing = createRateLimit(limits.pairingsPer10Minutes, 10 * 60_000);

  const clientOf = (req: IncomingMessage) => {
    const forwarded = clientIpHeader ? req.headers[clientIpHeader] : undefined;
    return typeof forwarded === "string" && isIP(forwarded) ? forwarded : (req.socket.remoteAddress ?? "unknown");
  };

  function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
    res.writeHead(status, { ...HEADERS, "Content-Type": "application/json; charset=utf-8", ...headers });
    res.end(JSON.stringify(body));
  }

  const stateFor = (cookie: string | null) => {
    const access = pairing.access(cookie);
    return access.state === "active" ? { access, trial: trial.view() } : { access };
  };

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const path = (req.url ?? "/").split("?", 1)[0]!;
    const isRead = req.method === "GET" || req.method === "HEAD";
    if (isRead && path === "/healthz") return send(res, 200, { ok: true });

    const client = clientOf(req);
    if (!allowRequest(client)) throw new HttpError(429, "too_many_requests");

    const file = isRead && Object.hasOwn(ASSETS, path) ? ASSETS[path] : undefined;
    if (file) {
      res.writeHead(200, { ...HEADERS, "Content-Type": file.type });
      res.end(req.method === "HEAD" ? undefined : file.body);
      return;
    }

    const cookie = cookieOf(req);
    if (req.method === "GET" && path === "/api/state") return send(res, 200, stateFor(cookie));
    if (req.method !== "POST" || (path !== "/api/pair" && path !== "/api/action")) {
      throw new HttpError(404, "not_found");
    }

    if (req.headers.origin !== publicOrigin) throw new HttpError(403, "bad_origin");
    const body = await readJson(req);

    if (path === "/api/pair") {
      if (pairing.access(cookie).state !== "none") return send(res, 200, stateFor(cookie));
      if (!allowPairing(client)) throw new HttpError(429, "too_many_requests");
      const fresh = pairing.request(client);
      if (!fresh) throw new HttpError(429, "too_many_codes");
      return send(res, 200, stateFor(fresh), {
        "Set-Cookie": `${COOKIE}=${fresh}; Path=/; Max-Age=${COOKIE_MAX_AGE_S}; HttpOnly; Secure; SameSite=Strict`,
      });
    }

    if (pairing.access(cookie).state !== "active") throw new HttpError(401, "not_paired");
    trial.act(body);
    return send(res, 200, stateFor(cookie));
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (res.headersSent) return void res.destroy();
      if (error instanceof ActionRefused) return send(res, 409, { error: error.code });
      if (error instanceof HttpError) return send(res, error.status, { error: error.code }, { Connection: "close" });
      return send(res, 500, { error: "internal" });
    });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  server.maxConnections = 200;
  return server;
}
