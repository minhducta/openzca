// Server-side checks of media inputs: local paths must stay inside the media root (or the request's
// own upload dir); URLs must be http(s) and, by default, not point at private or loopback addresses.
import dns from "node:dns/promises";
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { OpError } from "../errors.js";

function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/** Resolves `input` (absolute, or relative to the media root) and checks it, symlinks resolved. */
export async function checkMediaPath(
  input: string,
  roots: { mediaRoot?: string; uploadDir?: string },
): Promise<string> {
  const trimmed = input.trim();
  if (!trimmed) throw new OpError("bad_request", "Empty file path.");
  if (roots.uploadDir && path.isAbsolute(trimmed)) {
    const uploadReal = await fs.realpath(roots.uploadDir);
    const resolvedUpload = path.resolve(trimmed);
    if (isInside(uploadReal, resolvedUpload) || isInside(roots.uploadDir, resolvedUpload)) return resolvedUpload;
  }
  if (!roots.mediaRoot) {
    throw new OpError(
      "bad_request",
      "Local file paths are disabled on this server (start it with --media-root); upload the file or give a URL.",
    );
  }
  const rootReal = await fs.realpath(roots.mediaRoot);
  if (trimmed.split(/[\\/]/).includes("..")) {
    throw new OpError("bad_request", "File path must not contain '..'.");
  }
  const candidate = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(rootReal, trimmed);
  let real: string;
  try {
    real = await fs.realpath(candidate);
  } catch {
    throw new OpError("not_found", "File not found under the media root.");
  }
  if (!isInside(rootReal, real)) {
    throw new OpError("bad_request", "File path is outside the media root.");
  }
  return real;
}

function isPrivateIPv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  const [a, b] = parts;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

export function isPrivateAddress(ip: string): boolean {
  if (net.isIPv4(ip)) return isPrivateIPv4(ip);
  const lower = ip.toLowerCase();
  if (lower.startsWith("::ffff:")) {
    const mapped = lower.slice(7);
    return net.isIPv4(mapped) ? isPrivateIPv4(mapped) : true;
  }
  return (
    lower === "::" ||
    lower === "::1" ||
    lower.startsWith("fc") ||
    lower.startsWith("fd") ||
    lower.startsWith("fe8") ||
    lower.startsWith("fe9") ||
    lower.startsWith("fea") ||
    lower.startsWith("feb") ||
    lower.startsWith("ff")
  );
}

/**
 * Checks a media URL before the server downloads it. Redirects are followed by the download itself
 * and are not re-checked (documented limit).
 */
export async function checkMediaUrl(input: string, allowPrivate: boolean): Promise<void> {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new OpError("bad_request", `Invalid URL: ${input}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new OpError("bad_request", "Only http and https URLs are accepted.");
  }
  if (url.username || url.password) {
    throw new OpError("bad_request", "URLs with credentials are not accepted.");
  }
  if (allowPrivate) return;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  let addresses: string[];
  if (net.isIP(host)) {
    addresses = [host];
  } else {
    try {
      addresses = (await dns.lookup(host, { all: true })).map((entry) => entry.address);
    } catch {
      throw new OpError("bad_request", `Cannot resolve host of URL: ${url.hostname}`);
    }
  }
  if (addresses.length === 0 || addresses.some(isPrivateAddress)) {
    throw new OpError(
      "bad_request",
      "URL points to a private or loopback address (set OPENZCA_SERVE_ALLOW_PRIVATE_URLS=1 to allow).",
    );
  }
}
