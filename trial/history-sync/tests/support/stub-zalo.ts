/**
 * A stand-in for Zalo's servers and for the phone. It answers the login requests, remembers every request
 * and every session it opened. Used in process (`stub.fetch`) and behind TLS in the container test.
 */
import { buildDecoder } from "./fake-decoder.ts";

export type Seen = { method: string; url: string; headers: Record<string, string>; body: string };
export type Reply = { status?: number; headers?: [string, string][]; body?: string | Uint8Array };
type PhoneAnswer = Record<string, unknown>;

/** A real 1x1 PNG. */
export const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

export type StubOptions = {
  /** How long a poll is held open before "not yet". */
  holdMs?: number;
  logout?: "ok" | "no_token" | "no_page" | "setsid_fails";
  decoder?: "ok" | "needs_codegen" | "missing";
  loginPage?: "ok" | "changed";
  /** Answers for what comes after the login (stub-account.ts). */
  account?: (seen: Seen, session: string | undefined) => Reply | undefined;
};

export function createStubZalo(options: StubOptions = {}) {
  const { holdMs = 5, logout = "ok", decoder = "ok", loginPage = "ok" } = options;
  const requests: Seen[] = [];
  const sessions = new Set<string>();
  let codes = 0;
  let currentCode = "";
  const queues: Record<"scan" | "confirm", PhoneAnswer[]> = { scan: [], confirm: [] };
  const waiting: Record<"scan" | "confirm", (() => void)[]> = { scan: [], confirm: [] };

  const json = (value: unknown, headers: [string, string][] = []): Reply => ({
    headers: [["content-type", "application/json"], ...headers],
    body: JSON.stringify(value),
  });

  const push = (queue: "scan" | "confirm", answer: PhoneAnswer) => {
    queues[queue].push(answer);
    for (const wake of waiting[queue].splice(0)) wake();
  };

  async function poll(queue: "scan" | "confirm"): Promise<PhoneAnswer> {
    if (queues[queue].length === 0) {
      await new Promise<void>((resolve) => {
        waiting[queue].push(resolve);
        setTimeout(resolve, holdMs);
      });
    }
    return queues[queue].shift() ?? { error_code: 8, error_message: "not yet", data: null };
  }

  const sessionOf = (seen: Seen) => /zpsid=([^;]+)/.exec(seen.headers.cookie ?? "")?.[1];

  async function handle(seen: Seen): Promise<Reply> {
    requests.push(seen);
    const url = new URL(seen.url);
    switch (`${seen.method} ${url.host}${url.pathname}`) {
      case "GET id.zalo.me/account":
        return {
          headers: [["set-cookie", "zlogin=page; Domain=id.zalo.me; Path=/; Secure"]],
          body: loginPage === "ok" ? '<script src="https://stc-zlogin.zdn.vn/main-9.8.7.js"></script>' : "<html></html>",
        };
      case "POST id.zalo.me/account/logininfo":
      case "POST id.zalo.me/account/verify-client":
        return json({ error_code: 0, data: {} });
      case "POST id.zalo.me/account/authen/qr/generate":
        currentCode = `code-${++codes}`;
        return json({
          error_code: 0,
          data: {
            code: currentCode,
            image: `data:image/png;base64,${PNG}`,
            token: "first-token",
            options: { enabledCheckOCR: false, enabledMultiLayer: false },
          },
        });
      case "POST id.zalo.me/account/authen/qr/waiting-scan":
        return json(await poll("scan"));
      case "POST id.zalo.me/account/authen/qr/waiting-confirm": {
        const answer = await poll("confirm");
        if (answer.error_code !== 0) return json(answer);
        const id = `session-${sessions.size + 1}`;
        sessions.add(id);
        return json(answer, [["set-cookie", `zpsid=${id}; Domain=.zalo.me; Path=/; Secure; HttpOnly`]]);
      }
      case "POST id.zalo.me/jr/logout-token":
        return logout === "no_token" || !sessionOf(seen)
          ? json({ error_code: -1, error_message: "no session" })
          : json({ error_code: 0, data: { token: "logout-token" } });
      case "POST id.zalo.me/account/logout": {
        if (logout === "no_page") return { body: "<html>error</html>" };
        sessions.delete(sessionOf(seen) ?? "");
        return { body: '<script>listSetSidUrls: ["https://jr.zaloapp.com/jr/setsid?x=1","https://jr.chat.zalo.me/jr/setsid?x=1"]</script>' };
      }
      case "GET jr.zaloapp.com/jr/setsid":
      case "GET jr.chat.zalo.me/jr/setsid":
        return { status: logout === "setsid_fails" ? 500 : 200, body: "" };
      case "GET chat.zalo.me/":
        return { body: '<script src="sync-v2-worker.0a1b2c.js"></script>' };
      case "GET chat.zalo.me/sync-v2-worker.0a1b2c.js":
        return decoder === "missing" ? { status: 404 } : { body: 'load("libs/libzproto_wasm_bg.0a1b2c.wasm")' };
      case "GET chat.zalo.me/libs/libzproto_wasm_bg.0a1b2c.wasm":
        return { headers: [["content-type", "application/wasm"]], body: buildDecoder(decoder === "needs_codegen") };
      default:
        return options.account?.(seen, sessionOf(seen)) ?? { status: 404, body: "" };
    }
  }

  const stubFetch = async (input: unknown, init: RequestInit = {}): Promise<Response> => {
    init.signal?.throwIfAborted();
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, name) => (headers[name] = value));
    const seen: Seen = {
      method: init.method ?? "GET",
      url: String(input),
      headers,
      body: init.body ? String(init.body) : "",
    };
    const reply = await new Promise<Reply>((resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      handle(seen).then(resolve, reject);
    });
    return new Response((reply.body ?? "") as BodyInit, { status: reply.status ?? 200, headers: reply.headers });
  };

  return {
    handle,
    fetch: stubFetch as typeof fetch,
    requests,
    /** Sessions the stub still holds open: what a logout has to empty. */
    sessions,
    paths: () => requests.map((r) => `${r.method} ${new URL(r.url).host}${new URL(r.url).pathname}`),
    phone: {
      scan: (data: Record<string, unknown> = {}) =>
        push("scan", { error_code: 0, data: { display_name: "Tài Khoản Thử", avatar: "https://avatar.example/a.png", ...data } }),
      /** The older second scan: a new code, and a token to draw. */
      askSecondScan: (data: Record<string, unknown> = {}) =>
        push("scan", {
          error_code: 0,
          data: { status: 4, new_qr_supported: false, code: "second-code", token: "second-token", image: PNG, ...data },
        }),
      scanError: (error_code: number) => push("scan", { error_code, data: null }),
      confirm: () => push("confirm", { error_code: 0, data: {} }),
      decline: () => push("confirm", { error_code: -13, data: null }),
      confirmError: (error_code: number) => push("confirm", { error_code, data: null }),
    },
  };
}

export type StubZalo = ReturnType<typeof createStubZalo>;
