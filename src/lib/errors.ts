// Errors with a stable code, so callers other than the CLI (the HTTP server) can classify failures.
// The message is unchanged: the CLI still prints "Error: <message>".

export type OpErrorCode =
  | "bad_request"
  | "not_found"
  | "not_logged_in"
  | "conflict"
  | "forbidden"
  | "zalo_error"
  | "unavailable"
  | "internal";

export class OpError extends Error {
  constructor(
    readonly code: OpErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "OpError";
  }
}

export function badRequest(message: string): OpError {
  return new OpError("bad_request", message);
}

export function notFound(message: string): OpError {
  return new OpError("not_found", message);
}
