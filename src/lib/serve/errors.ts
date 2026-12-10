// HTTP error shape {"error":{"code","message"}} and the mapping from operation errors.
import { ZaloApiError } from "zca-js";
import { OpError, type OpErrorCode } from "../errors.js";

export type HttpErrorCode =
  | OpErrorCode
  | "unauthorized"
  | "rate_limited"
  | "payload_too_large"
  | "unsupported_media_type"
  | "method_not_allowed"
  | "gateway_timeout";

const STATUS: Record<HttpErrorCode, number> = {
  bad_request: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  method_not_allowed: 405,
  not_logged_in: 409,
  conflict: 409,
  payload_too_large: 413,
  unsupported_media_type: 415,
  rate_limited: 429,
  internal: 500,
  zalo_error: 502,
  unavailable: 503,
  gateway_timeout: 504,
};

/** Codes as they appear in responses: 413/415/405 keep the generic `bad_request` code. */
const WIRE_CODE: Partial<Record<HttpErrorCode, string>> = {
  payload_too_large: "bad_request",
  unsupported_media_type: "bad_request",
  method_not_allowed: "bad_request",
  gateway_timeout: "zalo_error",
};

export class HttpError extends Error {
  constructor(
    readonly code: HttpErrorCode,
    message: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
    this.name = "HttpError";
  }

  get status(): number {
    return STATUS[this.code];
  }

  get wireCode(): string {
    return WIRE_CODE[this.code] ?? this.code;
  }
}

/** Marks errors raised while logging in, so they map to not_logged_in instead of zalo_error. */
export class LoginError extends Error {
  constructor(
    message: string,
    readonly cause: unknown,
  ) {
    super(message);
    this.name = "LoginError";
  }
}

export function toHttpError(error: unknown): HttpError {
  if (error instanceof HttpError) return error;
  if (error instanceof OpError) return new HttpError(error.code, error.message);
  if (error instanceof LoginError) {
    if (error.cause instanceof OpError) return new HttpError(error.cause.code, error.cause.message);
    if (error.cause instanceof ZaloApiError) return new HttpError("not_logged_in", `Login failed: ${error.message}`);
    return new HttpError("zalo_error", `Login failed: ${error.message}`);
  }
  if (error instanceof ZaloApiError) return new HttpError("zalo_error", error.message);
  if (error instanceof Error && isNetworkError(error)) return new HttpError("zalo_error", error.message);
  return new HttpError("internal", "Internal server error.");
}

function isNetworkError(error: Error): boolean {
  const code = (error as NodeJS.ErrnoException).code ?? (error.cause as NodeJS.ErrnoException | undefined)?.code;
  if (code && /^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|UND_ERR_)/.test(code)) return true;
  return error.name === "TypeError" && /fetch failed/i.test(error.message);
}

/**
 * Errors that mean the Zalo session behind a pooled API is no longer valid. Unverified against Zalo:
 * HTTP 401/403 and a response that cannot be decrypted (secret key rotated), plus any Zalo error code
 * listed in OPENZCA_SERVE_SESSION_ERROR_CODES.
 */
export function isSessionExpiredError(error: unknown): boolean {
  if (!(error instanceof ZaloApiError)) return false;
  if (/status code (401|403)\b/.test(error.message)) return true;
  if (/Failed to parse response data/.test(error.message)) return true;
  const configured = (process.env.OPENZCA_SERVE_SESSION_ERROR_CODES ?? "")
    .split(",")
    .map((value) => Number.parseInt(value.trim(), 10))
    .filter((value) => Number.isFinite(value));
  return error.code !== null && error.code !== undefined && configured.includes(Number(error.code));
}
