/**
 * One QR scan, from the login page to the answer of the phone. All kinds run through here (kinds.ts).
 * Header for header the requests of zca-js; tests/login-parity.test.ts compares them.
 * It stops at the confirm step: there is no `checksession` in this file.
 */
import { CHAT_URL, type QrKind } from "./kinds.ts";
import { logoutSession, type LogoutResult } from "./logout.ts";
import type { NameVerdict } from "./names.ts";
import { drawQr, secondQrText, serverQr } from "./qr.ts";
import { request, type ContextBase } from "./zca.ts";

const ID = "https://id.zalo.me";
const NOT_YET = 8;
const DECLINED = -13;
const EXPIRED = -14;
const STATUS_SECOND_SCAN = 4;
const STATUS_FAILED = 5;
/** The server may ask for another scan each time; more than this is not a login that will work. */
const MAX_EXTRA_SCANS = 3;
const MAX_NETWORK_ERRORS = 5;

export type ScanLimits = {
  /** How long a code is shown. Reading the confirm screen does not count. */
  scanMs: number;
  confirmMs: number;
  requestMs: number;
  /** Pause before a long poll that came back at once is asked again. */
  pauseMs: number;
};
export const DEFAULT_LIMITS: ScanLimits = { scanMs: 100_000, confirmMs: 300_000, requestMs: 20_000, pauseMs: 1_000 };

export const SCAN_OUTCOMES = [
  "declined",
  "qr_expired",
  "confirm_timeout",
  "confirmed_by_mistake",
  "confirmed",
  "wrong_account",
  "hub_account",
  "not_testable",
  "failed",
  "stopped",
] as const;
export type ScanOutcome = (typeof SCAN_OUTCOMES)[number];

export const SCAN_ERRORS = [
  "login_page",
  "generate",
  "qr_image",
  "scan_answer",
  "scan_failed",
  "second_scan",
  "confirm_answer",
  "network",
  "internal",
] as const;
export type ScanError = (typeof SCAN_ERRORS)[number];

/** Counts and codes only: this object is printed. */
export type ScanRecord = {
  outcome: ScanOutcome;
  error: ScanError | null;
  zaloCode: number | null;
  /** `status` of each scan answer, in order. */
  statuses: (number | null)[];
  newQrSupported: boolean | null;
  secondImagePresent: boolean | null;
  secondTokenPresent: boolean | null;
  extraScans: number;
  scanMs: number | null;
  confirmMs: number | null;
  logout: LogoutResult | null;
};

export type ScanEvent =
  | { type: "qr"; image: string; layer: number; expiresAt: number }
  | { type: "scanned"; name: string | null; avatar: string | null; verdict: NameVerdict }
  /** Only with `keepSession`: the phone agreed, and the caller now owns the session. */
  | { type: "confirmed"; url: string | null };

class ScanFailure extends Error {
  code: ScanError;
  zaloCode: number | null;
  constructor(code: ScanError, zaloCode: unknown = null) {
    super(code);
    this.code = code;
    this.zaloCode = Number.isInteger(zaloCode) ? (zaloCode as number) : null;
  }
}

export const CLIENT_HINTS = {
  "accept-language": "vi-VN,vi;q=0.9,fr-FR;q=0.8,fr;q=0.7,en-US;q=0.6,en;q=0.5",
  "sec-ch-ua": '"Chromium";v="130", "Google Chrome";v="130", "Not?A_Brand";v="99"',
  "sec-ch-ua-mobile": "?0",
  "sec-ch-ua-platform": '"Windows"',
  "Referrer-Policy": "strict-origin-when-cross-origin",
};

const accountUrl = (continueUrl: string) => `${ID}/account?continue=${encodeURIComponent(continueUrl)}`;

/** @returns the build number of the login page, or undefined */
export async function loadLoginPage(ctx: ContextBase, signal?: AbortSignal): Promise<string | undefined> {
  const response = await request(ctx, accountUrl(CHAT_URL), {
    method: "GET",
    signal,
    headers: {
      ...CLIENT_HINTS,
      accept:
        "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7",
      "cache-control": "max-age=0",
      priority: "u=0, i",
      "sec-fetch-dest": "document",
      "sec-fetch-mode": "navigate",
      "sec-fetch-site": "same-site",
      "sec-fetch-user": "?1",
      "upgrade-insecure-requests": "1",
      Referer: CHAT_URL,
    },
  });
  return (await response.text()).match(/https:\/\/stc-zlogin\.zdn\.vn\/main-([\d.]+)\.js/)?.[1];
}

const post = (
  ctx: ContextBase,
  path: string,
  refererContinue: string,
  fields: [string, string][],
  signal: AbortSignal,
) =>
  request(ctx, `${ID}/account/${path}`, {
    method: "POST",
    signal,
    headers: {
      ...CLIENT_HINTS,
      accept: "*/*",
      "content-type": "application/x-www-form-urlencoded",
      priority: "u=1, i",
      "sec-fetch-dest": "empty",
      "sec-fetch-mode": "cors",
      "sec-fetch-site": "same-origin",
      Referer: accountUrl(refererContinue),
    },
    body: new URLSearchParams(fields),
  });

type Answer = { error_code?: number; data?: Record<string, unknown> | null };

const wait = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });

/** Ask until the answer is something else than "not yet". Rejects when `signal` aborts. */
async function longPoll(send: () => Promise<Response>, signal: AbortSignal, pauseMs: number): Promise<Answer> {
  let networkErrors = 0;
  for (;;) {
    signal.throwIfAborted();
    const asked = Date.now();
    try {
      const response = await send();
      // As the pin does: a gateway that gave up on a long poll means "not yet".
      if (response.status !== 502 && response.status !== 504) {
        const answer = (await response.json()) as Answer;
        if (answer?.error_code !== NOT_YET) return answer ?? {};
      }
      networkErrors = 0;
    } catch {
      signal.throwIfAborted();
      if (++networkErrors >= MAX_NETWORK_ERRORS) throw new ScanFailure("network");
    }
    if (Date.now() - asked < pauseMs) await wait(pauseMs, signal);
  }
}

const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : null);

function httpsUrl(value: unknown): string | null {
  return typeof value === "string" && URL.canParse(value) && new URL(value).protocol === "https:" ? value : null;
}

export type ScanOptions = {
  kind: QrKind;
  ctx: ContextBase;
  checkName: (returned: unknown) => NameVerdict;
  onEvent: (event: ScanEvent) => void;
  /**
   * Stops the scan. Once the phone shows the confirm screen the poll goes on in spite of it, until the
   * phone answers or `confirmMs` ends: a confirm that arrives late must still be logged out.
   */
  signal: AbortSignal;
  limits?: ScanLimits;
  /** Part B wants the login. Part A leaves this out: there a confirm is a mistake and is logged out. */
  keepSession?: boolean;
};

export async function runScan(options: ScanOptions): Promise<ScanRecord> {
  const { kind, ctx, signal, onEvent, limits = DEFAULT_LIMITS } = options;
  const record: ScanRecord = {
    outcome: "failed",
    error: null,
    zaloCode: null,
    statuses: [],
    newQrSupported: null,
    secondImagePresent: null,
    secondTokenPresent: null,
    extraScans: 0,
    scanMs: null,
    confirmMs: null,
    logout: null,
  };
  const end = (outcome: ScanOutcome) => {
    record.outcome = outcome;
    return record;
  };

  try {
    const short = () => AbortSignal.any([signal, AbortSignal.timeout(limits.requestMs)]);

    const version = await loadLoginPage(ctx, short());
    if (!version) throw new ScanFailure("login_page");
    const v: [string, string] = ["v", version];
    const target: [string, string] = ["continue", kind.continueUrl];

    // zca-js ignores the answers of these two, failures included.
    const ignore = async (path: string, fields: [string, string][]) => {
      try {
        await (await post(ctx, path, kind.continueUrl, fields, short())).text();
      } catch {
        signal.throwIfAborted();
      }
    };
    await ignore("logininfo", [target, v]);
    if (kind.verifyClient) await ignore("verify-client", [["type", "device"], target, v]);

    const generated = (await (
      await post(
        ctx,
        "authen/qr/generate",
        kind.continueUrl,
        [...(kind.cliGenQR ? [["cliGenQR", kind.cliGenQR] as [string, string]] : []), target, v],
        short(),
      )
    ).json()) as Answer;
    let code = text(generated?.data?.code);
    if (!code) throw new ScanFailure("generate", generated?.error_code);
    let image = serverQr(generated.data?.image);
    if (!image) throw new ScanFailure("qr_image");

    // ---- scan, as often as the server asks for one ----
    let scanned: Record<string, unknown>;
    for (;;) {
      const shownAt = Date.now();
      onEvent({ type: "qr", image, layer: record.extraScans + 1, expiresAt: shownAt + limits.scanMs });
      const expiry = AbortSignal.timeout(limits.scanMs);
      const polling = AbortSignal.any([signal, expiry]);
      const fields: [string, string][] = [["code", code], ["continue", CHAT_URL], v];
      let answer: Answer;
      try {
        answer = await longPoll(
          () => post(ctx, "authen/qr/waiting-scan", CHAT_URL, fields, polling),
          polling,
          limits.pauseMs,
        );
      } catch (error) {
        if (expiry.aborted && !signal.aborted) return end("qr_expired");
        throw error;
      }
      record.scanMs = Date.now() - shownAt;
      if (answer.error_code === EXPIRED) return end("qr_expired");
      if (!answer.data) throw new ScanFailure("scan_answer", answer.error_code);
      scanned = answer.data;

      const status = Number.isInteger(scanned.status) ? (scanned.status as number) : null;
      record.statuses.push(status);
      if (status === STATUS_FAILED) throw new ScanFailure("scan_failed", answer.error_code);
      if (status !== STATUS_SECOND_SCAN) break;

      const token = text(scanned.token);
      record.newQrSupported = scanned.new_qr_supported === true;
      record.secondImagePresent = text(scanned.image) !== null;
      record.secondTokenPresent = token !== null;
      // The trusted-device flow needs a proof made by Zalo's own module: out of this trial.
      if (record.newQrSupported) return end("not_testable");
      if (++record.extraScans > MAX_EXTRA_SCANS) throw new ScanFailure("second_scan");
      code = text(scanned.code);
      image = token ? drawQr(secondQrText(token)) : serverQr(scanned.image);
      if (!code || !image) throw new ScanFailure("second_scan");
    }

    // ---- the phone shows the confirm screen ----
    const verdict = options.checkName(scanned.display_name);
    onEvent({ type: "scanned", name: text(scanned.display_name), avatar: httpsUrl(scanned.avatar), verdict });
    if (verdict !== "ok") return end(verdict);

    const confirmFields: [string, string][] = [
      ["code", code],
      ...(kind.sendGToken ? ([["gToken", ""], ["gAction", "CONFIRM_QR"]] as [string, string][]) : []),
      ["continue", CHAT_URL],
      v,
    ];
    const confirmFrom = Date.now();
    const confirmLimit = AbortSignal.timeout(limits.confirmMs);
    let confirm: Answer;
    try {
      confirm = await longPoll(
        () => post(ctx, "authen/qr/waiting-confirm", CHAT_URL, confirmFields, confirmLimit),
        confirmLimit,
        limits.pauseMs,
      );
    } catch (error) {
      if (confirmLimit.aborted) return end("confirm_timeout");
      throw error;
    }
    record.confirmMs = Date.now() - confirmFrom;
    if (confirm.error_code === DECLINED) return end("declined");
    if (confirm.error_code === EXPIRED) return end("confirm_timeout");
    if (confirm.error_code !== 0) throw new ScanFailure("confirm_answer", confirm.error_code);

    if (options.keepSession && !signal.aborted) {
      onEvent({ type: "confirmed", url: text(confirm.data?.url) });
      return end("confirmed");
    }
    record.logout = await logoutSession(ctx, limits.pauseMs);
    return end("confirmed_by_mistake");
  } catch (error) {
    if (signal.aborted && !(error instanceof ScanFailure)) return end("stopped");
    if (error instanceof ScanFailure) {
      record.error = error.code;
      record.zaloCode = error.zaloCode;
    } else {
      record.error = record.statuses.length > 0 ? "internal" : "network";
    }
    return end("failed");
  }
}
