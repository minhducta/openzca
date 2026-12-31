// The text of a message as both sides of the history preview compare it, and its keyed hash. The hub has the same
// function in Go; tests/fixtures/history-text-vectors.json is the contract between the two.
import { createHmac } from "node:crypto";

/** Unicode White_Space, the set Go's `unicode.IsSpace` uses. `String.trim` differs (U+0085, U+FEFF). */
const SPACE = /\p{White_Space}/u;

function trim(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && SPACE.test(text[start]!)) start += 1;
  while (end > start && SPACE.test(text[end - 1]!)) end -= 1;
  return text.slice(start, end);
}

/**
 * 1. line ends become `\n`; 2. trim; 3. when the last line is the `[reply context: …]` line that `listen` appends to
 * a reply, drop it and trim again; 4. NFC.
 */
export function normalizeText(text: string): string {
  let out = trim(text.replace(/\r\n?/g, "\n"));
  const lastLine = out.slice(out.lastIndexOf("\n") + 1);
  if (lastLine.startsWith("[reply context: ") && lastLine.endsWith("]")) {
    out = trim(out.slice(0, out.length - lastLine.length));
  }
  return out.normalize("NFC");
}

/** HMAC-SHA256 (hex) of the normalised text, or null when nothing is left of it. */
export function hashText(text: string, key: Buffer): string | null {
  const normalized = normalizeText(text);
  return normalized === "" ? null : createHmac("sha256", key).update(normalized, "utf8").digest("hex");
}
