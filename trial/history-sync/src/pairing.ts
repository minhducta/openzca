/**
 * Access without a secret sent to anyone. A browser gets a random cookie and a short code. The code opens
 * nothing: an operator approves it with a command inside the container, and only the browser that already
 * holds the matching cookie is let in. Memory only; cookies are kept as hashes.
 */
import { createHash, randomBytes, randomInt } from "node:crypto";

/** Without 0/O, 1/I/L: the code is read from a screen and typed again. */
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 6;
export const CODE_TTL_MS = 60 * 60_000;
export const MAX_WAITING = 20;
/** One address cannot use up the waiting list. */
export const MAX_WAITING_PER_CLIENT = 3;

type Waiting = { code: string; expiresAt: number; client: string };

const hash = (cookie: string) => createHash("sha256").update(cookie).digest("hex");

export type Access = { state: "none" } | { state: "waiting"; code: string; secondsLeft: number } | { state: "active" };

export function createPairing(now: () => number = Date.now) {
  /** Hash of the cookie -> its code. A lookup by hash tells nothing about the cookie. */
  const waiting = new Map<string, Waiting>();
  let active: string | null = null;

  const dropExpired = () => {
    for (const [key, entry] of waiting) if (entry.expiresAt <= now()) waiting.delete(key);
  };

  function access(cookie: string | null): Access {
    dropExpired();
    if (!cookie) return { state: "none" };
    const key = hash(cookie);
    if (key === active) return { state: "active" };
    const entry = waiting.get(key);
    return entry
      ? { state: "waiting", code: entry.code, secondsLeft: Math.round((entry.expiresAt - now()) / 1000) }
      : { state: "none" };
  }

  return {
    access,
    /** @returns the new cookie, or null when the waiting list is full */
    request(client: string): string | null {
      dropExpired();
      const own = [...waiting.values()].filter((entry) => entry.client === client).length;
      if (waiting.size >= MAX_WAITING || own >= MAX_WAITING_PER_CLIENT) return null;
      const taken = new Set([...waiting.values()].map((entry) => entry.code));
      let code: string;
      do {
        code = Array.from({ length: CODE_LENGTH }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
      } while (taken.has(code));
      const cookie = randomBytes(32).toString("base64url");
      waiting.set(hash(cookie), { code, client, expiresAt: now() + CODE_TTL_MS });
      return cookie;
    },
    /** The approved browser replaces the one before it: one is active at a time. */
    approve(code: string): boolean {
      dropExpired();
      const wanted = code.trim().toUpperCase();
      for (const [key, entry] of waiting) {
        if (entry.code !== wanted) continue;
        waiting.delete(key);
        active = key;
        return true;
      }
      return false;
    },
    revoke() {
      active = null;
    },
  };
}

export type Pairing = ReturnType<typeof createPairing>;
