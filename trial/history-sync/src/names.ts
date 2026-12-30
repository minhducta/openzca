/** Guard 1: the account whose name was typed, and never a channel of the hub. */
export type NameVerdict = "ok" | "wrong_account" | "hub_account";

/** Computers and phones compose Vietnamese letters differently; spaces are not part of the check. */
export const normalizeName = (name: string) => name.normalize("NFC").replace(/\s+/gu, " ").trim();

/** The block list also ignores case: a false alarm there is harmless, a miss is not. */
const blockKey = (name: string) => normalizeName(name).toLocaleLowerCase("vi");

export const isHubName = (name: string, hubNames: readonly string[]) =>
  hubNames.some((hub) => blockKey(hub) === blockKey(name));

/** `returned` is what Zalo answered: anything but the typed name, a missing name included, is refused. */
export function checkName(typed: string, returned: unknown, hubNames: readonly string[]): NameVerdict {
  if (typeof returned !== "string" || !normalizeName(returned)) return "wrong_account";
  if (isHubName(returned, hubNames)) return "hub_account";
  return normalizeName(typed) === normalizeName(returned) ? "ok" : "wrong_account";
}
