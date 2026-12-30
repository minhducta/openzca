/**
 * Second layer of guard 1: the account ids of the hub's personal channels, as salted hashes, so that no id is
 * in a file or in the environment. One hash is `sha256(salt + ":" + uid)` in hex.
 */
import { createHash } from "node:crypto";

export const hashUid = (salt: string, uid: string) => createHash("sha256").update(`${salt}:${uid}`).digest("hex");

/** @returns null when the value does not have the form `{"salt":"…","hashes":["…"]}` */
export function readHubUids(json: string): ((uid: string) => boolean) | null {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return null;
  }
  const { salt, hashes } = (value ?? {}) as { salt?: unknown; hashes?: unknown };
  if (typeof salt !== "string" || !/^[0-9a-f]{32,}$/.test(salt)) return null;
  if (!Array.isArray(hashes) || !hashes.every((h) => typeof h === "string" && /^[0-9a-f]{64}$/.test(h))) return null;
  const known = new Set<string>(hashes);
  return (uid) => known.has(hashUid(salt, uid));
}
