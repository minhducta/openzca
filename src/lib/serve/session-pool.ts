// One zca-js API per profile, logged in lazily and reused. A changed credentials.json (auth login or
// logout from another process) drops the pooled session.
import fs from "node:fs/promises";
import type { API } from "zca-js";
import { OpError } from "../errors.js";
import { getCredentialsPath, loadCredentials } from "../store.js";
import { LoginError } from "./errors.js";

export type ApiFactory = (profile: string) => Promise<API>;

export type SessionState = "none" | "logging_in" | "ready" | "error";

type Session = {
  state: SessionState;
  api?: API;
  login?: Promise<API>;
  credentialsMtimeMs?: number;
  lastError?: string;
};

async function credentialsMtime(profile: string): Promise<number | null> {
  try {
    return (await fs.stat(getCredentialsPath(profile))).mtimeMs;
  } catch {
    return null;
  }
}

export class SessionPool {
  private readonly sessions = new Map<string, Session>();

  constructor(private readonly factory: ApiFactory) {}

  state(profile: string): SessionState {
    return this.sessions.get(profile)?.state ?? "none";
  }

  /** Forgets the pooled API; the next get() logs in again. */
  invalidate(profile: string): void {
    this.sessions.delete(profile);
  }

  /** Replaces the pooled API (after a QR login). */
  async adopt(profile: string, api: API): Promise<void> {
    this.sessions.set(profile, {
      state: "ready",
      api,
      credentialsMtimeMs: (await credentialsMtime(profile)) ?? undefined,
    });
  }

  async get(profile: string): Promise<API> {
    const mtime = await credentialsMtime(profile);
    if (mtime === null) {
      this.sessions.delete(profile);
      throw new OpError("not_logged_in", `Profile "${profile}" has no credentials. Run: auth login`);
    }
    const current = this.sessions.get(profile);
    if (current?.state === "ready" && current.api && current.credentialsMtimeMs === mtime) {
      return current.api;
    }
    if (current?.state === "logging_in" && current.login && current.credentialsMtimeMs === mtime) {
      return current.login;
    }

    const session: Session = { state: "logging_in", credentialsMtimeMs: mtime };
    session.login = (async () => {
      try {
        const api = await this.factory(profile);
        if (this.sessions.get(profile) === session) {
          session.state = "ready";
          session.api = api;
          session.login = undefined;
        }
        return api;
      } catch (error) {
        if (this.sessions.get(profile) === session) {
          session.state = "error";
          session.login = undefined;
          session.lastError = error instanceof Error ? error.message : String(error);
        }
        if (error instanceof OpError) throw error;
        throw new LoginError(error instanceof Error ? error.message : String(error), error);
      }
    })();
    this.sessions.set(profile, session);
    return session.login;
  }

  /** Values of the stored credentials that must never leave the server. */
  async secrets(profile: string): Promise<string[]> {
    const stored = await loadCredentials(profile).catch(() => null);
    if (!stored) return [];
    const values = new Set<string>();
    if (typeof stored.imei === "string" && stored.imei.length >= 6) values.add(stored.imei);
    const collect = (value: unknown) => {
      if (typeof value === "string") {
        if (value.length >= 8) values.add(value);
      } else if (Array.isArray(value)) {
        value.forEach(collect);
      } else if (value && typeof value === "object") {
        const record = value as Record<string, unknown>;
        if (typeof record.value === "string" && record.value.length >= 8) values.add(record.value);
        if (Array.isArray(record.cookies)) record.cookies.forEach(collect);
      }
    };
    collect(stored.cookie);
    return Array.from(values);
  }
}
