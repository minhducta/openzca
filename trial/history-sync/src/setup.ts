/** The first form of both parts: which phone, and the name of the one account that may be used (guard 1). */
import { isHubName, normalizeName } from "./names.ts";
import { PHONES, type Phone } from "./steps.ts";

export const ACTION_ERRORS = [
  "bad_request",
  "bad_name",
  "hub_account",
  "bad_version",
  "not_now",
  "still_closing",
  "too_many_scans",
  "too_many_syncs",
  "answers_missing",
] as const;
export type ActionError = (typeof ACTION_ERRORS)[number];

export class ActionRefused extends Error {
  code: ActionError;
  constructor(code: ActionError) {
    super(code);
    this.code = code;
  }
}

export const includes = <T extends string>(list: readonly T[], value: unknown): value is T =>
  (list as readonly unknown[]).includes(value);

export function readSetup(
  input: Record<string, unknown>,
  hubNames: readonly string[],
): { phone: Phone; zaloVersion: string | null; accountName: string } {
  if (!includes(PHONES, input.phone)) throw new ActionRefused("bad_request");
  const version = typeof input.version === "string" ? input.version.trim() : "";
  if (version !== "" && !/^\d{1,2}(\.\d{1,2}){1,3}$/.test(version)) throw new ActionRefused("bad_version");
  const name = typeof input.name === "string" ? normalizeName(input.name) : "";
  if (!name || name.length > 100) throw new ActionRefused("bad_name");
  if (isHubName(name, hubNames)) throw new ActionRefused("hub_account");
  return { phone: input.phone, zaloVersion: version || null, accountName: name };
}
