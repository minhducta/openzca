// Bearer tokens for `zca serve`. Tokens are kept only as SHA-256 hashes and compared in constant time.
import crypto from "node:crypto";
import fs from "node:fs/promises";

export const MIN_TOKEN_LENGTH = 16;

export type TokenEntry = {
  name: string;
  hash: Buffer;
  /** Profiles this token may use; undefined = every profile the server serves. */
  profiles?: string[];
};

export type TokenStore = {
  entries: TokenEntry[];
  /** Returns the matching entry, or null. Always compares against every entry. */
  verify(token: string): TokenEntry | null;
};

function sha256(value: string): Buffer {
  return crypto.createHash("sha256").update(value, "utf8").digest();
}

export function hashToken(token: string): string {
  return sha256(token).toString("hex");
}

export function createTokenStore(entries: TokenEntry[]): TokenStore {
  return {
    entries,
    verify(token: string) {
      const candidate = sha256(token);
      let match: TokenEntry | null = null;
      for (const entry of entries) {
        // Constant time per entry, and no early exit: timing does not reveal which entry matched.
        if (crypto.timingSafeEqual(candidate, entry.hash) && !match) {
          match = entry;
        }
      }
      return match;
    },
  };
}

function plainEntry(name: string, token: string, profiles?: string[]): TokenEntry {
  if (token.length < MIN_TOKEN_LENGTH) {
    throw new Error(`Token "${name}" is too short (at least ${MIN_TOKEN_LENGTH} characters).`);
  }
  return { name, hash: sha256(token), ...(profiles ? { profiles } : {}) };
}

/**
 * Token file formats:
 *  - one token per line (blank lines and lines starting with # are ignored), each valid for every profile;
 *  - JSON {"tokens":[{"name":"agent-hub","sha256":"<hex>"|"token":"<plain>","profiles":["shop1"]}]}.
 * The file must not be readable by group or others.
 */
export async function loadTokenFile(filePath: string): Promise<TokenEntry[]> {
  const stat = await fs.stat(filePath);
  if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
    throw new Error(
      `Token file ${filePath} is readable by group or others (mode ${(stat.mode & 0o777).toString(8)}). Run: chmod 600 ${filePath}`,
    );
  }
  const raw = await fs.readFile(filePath, "utf8");
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    let parsed: { tokens?: unknown };
    try {
      parsed = JSON.parse(trimmed) as { tokens?: unknown };
    } catch {
      throw new Error(`Token file ${filePath} is not valid JSON.`);
    }
    if (!Array.isArray(parsed.tokens) || parsed.tokens.length === 0) {
      throw new Error(`Token file ${filePath} must contain a non-empty "tokens" array.`);
    }
    return parsed.tokens.map((item, index) => {
      const record = (item ?? {}) as Record<string, unknown>;
      const name = typeof record.name === "string" && record.name.trim() ? record.name.trim() : `token-${index + 1}`;
      const profiles = Array.isArray(record.profiles) ? record.profiles.map(String) : undefined;
      if (typeof record.sha256 === "string") {
        if (!/^[0-9a-f]{64}$/i.test(record.sha256)) {
          throw new Error(`Token "${name}": sha256 must be 64 hex characters.`);
        }
        return { name, hash: Buffer.from(record.sha256, "hex"), ...(profiles ? { profiles } : {}) };
      }
      if (typeof record.token === "string") {
        return plainEntry(name, record.token, profiles);
      }
      throw new Error(`Token "${name}" needs "sha256" or "token".`);
    });
  }
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  if (lines.length === 0) {
    throw new Error(`Token file ${filePath} has no token.`);
  }
  return lines.map((line, index) => plainEntry(`token-${index + 1}`, line));
}

export function tokenFromEnv(value: string | undefined): TokenEntry[] {
  const token = value?.trim();
  return token ? [plainEntry("env", token)] : [];
}

/** Reads `Authorization: Bearer <token>`. */
export function bearerToken(header: string | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match ? match[1] : null;
}
