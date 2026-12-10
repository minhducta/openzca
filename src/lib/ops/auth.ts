// `auth` and `account` commands (QR login is handled by the CLI and by the server's login job).
import {
  APP_HOME,
  PROFILES_FILE,
  addProfile,
  clearCache,
  clearCredentials,
  getCredentialsPath,
  listProfiles,
  loadCredentials,
  readCache,
  removeProfile,
  resolveProfileName,
  setDefaultProfile,
  setProfileLabel,
} from "../store.js";
import { normalizeAccountInfo, refreshCacheForProfile } from "../zalo-directory.js";
import { OpError, type OpContext } from "./context.js";

export type AuthStatus = {
  profile: string;
  loggedIn: true;
  userId: string;
  displayName: string;
  credentialsPath: string;
};

/** Checks the stored session against Zalo. */
export async function authStatus(ctx: OpContext): Promise<AuthStatus> {
  const { profile } = ctx;
  const credentials = await loadCredentials(profile);
  if (!credentials) {
    throw new OpError("not_logged_in", `Profile ${profile}: not logged in`);
  }
  const api = await ctx.getApi();
  const me = normalizeAccountInfo(await api.fetchAccountInfo());
  return {
    profile,
    loggedIn: true,
    userId: me.userId,
    displayName: me.displayName,
    credentialsPath: getCredentialsPath(profile),
  };
}

export async function authLogout(ctx: OpContext): Promise<{ profile: string; loggedOut: true }> {
  await clearCredentials(ctx.profile);
  return { profile: ctx.profile, loggedOut: true };
}

export async function authCacheRefresh(ctx: OpContext): Promise<{ profile: string; friends: number; groups: number }> {
  const api = await ctx.getApi();
  const counts = await refreshCacheForProfile(ctx.profile, api);
  return { profile: ctx.profile, ...counts };
}

export async function authCacheInfo(ctx: OpContext): Promise<Record<string, unknown>> {
  const cache = await readCache(ctx.profile);
  return {
    profile: ctx.profile,
    appHome: APP_HOME,
    profilesFile: PROFILES_FILE,
    friendsCount: cache.friends.length,
    groupsCount: cache.groups.length,
    updatedAt: cache.updatedAt,
  };
}

export async function authCacheClear(ctx: OpContext): Promise<{ profile: string; cleared: true }> {
  await clearCache(ctx.profile);
  return { profile: ctx.profile, cleared: true };
}

export type AccountRow = {
  name: string;
  label: string;
  default: boolean;
  active: boolean;
  loggedIn: boolean;
  createdAt: string;
  updatedAt: string;
};

export async function accountList(): Promise<AccountRow[]> {
  const db = await listProfiles();
  const active = await resolveProfileName();
  return Promise.all(
    Object.entries(db.profiles).map(async ([name, meta]) => ({
      name,
      label: meta.label ?? "",
      default: name === db.defaultProfile,
      active: name === active,
      loggedIn: Boolean(await loadCredentials(name)),
      createdAt: meta.createdAt,
      updatedAt: meta.updatedAt,
    })),
  );
}

export async function accountAdd(input: { name: string; label?: string }): Promise<{ name: string; label: string }> {
  try {
    await addProfile(input.name);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/already exists/.test(message)) throw new OpError("conflict", message);
    if (/Invalid profile name/.test(message)) throw new OpError("bad_request", message);
    throw error;
  }
  if (input.label) {
    await setProfileLabel(input.name, input.label);
  }
  return { name: input.name, label: input.label ?? "" };
}

export async function accountLabel(input: { name: string; label: string }): Promise<{ name: string; label: string }> {
  await setProfileLabel(input.name, input.label);
  return { name: input.name, label: input.label };
}

export async function accountRemove(input: { name: string }): Promise<{ name: string; removed: true }> {
  await removeProfile(input.name);
  return { name: input.name, removed: true };
}

export async function accountSwitch(input: { name: string }): Promise<{ defaultProfile: string }> {
  await setDefaultProfile(input.name);
  return { defaultProfile: input.name };
}
