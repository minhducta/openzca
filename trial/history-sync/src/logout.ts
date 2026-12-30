/**
 * End a session that exists only because the phone confirmed by mistake. `checksession` is never called:
 * the confirm answer already set the cookies of id.zalo.me, and Zalo's own logout page takes those.
 * Same requests as `src/apis/logout.ts` at the pin, which needs a full `api` object.
 */
import { CHAT_URL } from "./kinds.ts";
import { request, type ContextBase } from "./zca.ts";

const SET_SID_HOSTS = new Set(["jr.zaloapp.com", "jr.chat.zalo.me", "id.zalo.me"]);
const REQUEST_LIMIT_MS = 5_000;

export type LogoutResult = "ok" | "failed_token" | "failed_logout" | "failed_setsid";

function isSetSidUrl(value: unknown): value is string {
  if (typeof value !== "string" || !URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === "https:" && !url.port && SET_SID_HOSTS.has(url.hostname) && url.pathname === "/jr/setsid";
}

async function attempt(ctx: ContextBase): Promise<LogoutResult> {
  const send = (url: string, options: RequestInit) =>
    request(ctx, url, { ...options, signal: AbortSignal.timeout(REQUEST_LIMIT_MS) });

  let token: unknown;
  try {
    const response = await send("https://id.zalo.me/jr/logout-token", {
      method: "POST",
      body: new URLSearchParams({ continue: CHAT_URL }),
    });
    const answer = await response.json();
    if (answer?.error_code === 0) token = answer?.data?.token;
  } catch {
    // reported below as a missing token
  }
  if (typeof token !== "string" || !token) return "failed_token";

  let urls: unknown;
  try {
    const response = await send("https://id.zalo.me/account/logout", {
      method: "POST",
      body: new URLSearchParams({ token }),
    });
    const list = response.ok ? (await response.text()).match(/listSetSidUrls\s*:\s*(\[[^\]]*\])/)?.[1] : undefined;
    if (list) urls = JSON.parse(list);
  } catch {
    // reported below as a missing list
  }
  if (!Array.isArray(urls)) return "failed_logout";

  // These URLs come out of a page: only the ones a logout is known to use are followed.
  const results = await Promise.all(
    urls.map(async (url) => {
      if (!isSetSidUrl(url)) return false;
      try {
        return (await send(url, { method: "GET", headers: { Referer: "https://id.zalo.me/" } })).ok;
      } catch {
        return false;
      }
    }),
  );
  return results.every(Boolean) ? "ok" : "failed_setsid";
}

export async function logoutSession(ctx: ContextBase, pauseMs = 1_000): Promise<LogoutResult> {
  let result = await attempt(ctx);
  if (result !== "ok") {
    await new Promise((resolve) => setTimeout(resolve, pauseMs));
    result = await attempt(ctx);
  }
  return result;
}
