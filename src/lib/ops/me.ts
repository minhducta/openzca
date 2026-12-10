// `me` commands.
import { Gender } from "zca-js";
import { assertFilesExist, normalizeMediaInput } from "../media.js";
import { formatDateOnly, normalizeAccountInfo, normalizeMeInfoOutput } from "../zalo-directory.js";
import { badRequest, type OpContext } from "./context.js";

export async function meInfo(ctx: OpContext): Promise<Record<string, unknown>> {
  const api = await ctx.getApi();
  return normalizeMeInfoOutput(await api.fetchAccountInfo());
}

export async function meId(ctx: OpContext): Promise<{ userId: string }> {
  const api = await ctx.getApi();
  return { userId: api.getOwnId() };
}

export type MeUpdateInput = { name?: string; gender?: string; birthday?: string };

export async function meUpdate(ctx: OpContext, input: MeUpdateInput): Promise<unknown> {
  if (!input.name && !input.gender && !input.birthday) {
    throw badRequest("Provide at least one of --name, --gender, --birthday");
  }

  const api = await ctx.getApi();
  const currentInfo = normalizeAccountInfo(await api.fetchAccountInfo());
  const current = currentInfo.profile;
  const currentSdob = String(current.sdob ?? "");
  const currentDob = Number(current.dob ?? 0);

  let dob = input.birthday;
  if (!dob) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(currentSdob)) {
      dob = currentSdob;
    } else if (currentDob && Number.isFinite(currentDob)) {
      const ms = currentDob > 10_000_000_000 ? currentDob : currentDob * 1000;
      dob = formatDateOnly(new Date(ms));
    } else {
      dob = "1970-01-01";
    }
  }

  let gender = Number(current.gender) === Gender.Female ? Gender.Female : Gender.Male;
  if (input.gender) {
    const normalized = input.gender.trim().toLowerCase();
    if (normalized === "male") gender = Gender.Male;
    else if (normalized === "female") gender = Gender.Female;
    else throw badRequest('Gender must be "male" or "female"');
  }

  const name =
    input.name ?? String(current.displayName ?? current.zaloName ?? current.username ?? currentInfo.displayName);

  return api.updateProfile({
    profile: {
      name,
      dob: dob as `${string}-${string}-${string}`,
      gender,
    },
  });
}

export async function meAvatar(ctx: OpContext, input: { file: string }): Promise<unknown> {
  const api = await ctx.getApi();
  const normalizedFile = await ctx.checkLocalPath(normalizeMediaInput(input.file));
  await assertFilesExist([normalizedFile]);
  return api.changeAccountAvatar(normalizedFile);
}

export async function meAvatars(ctx: OpContext): Promise<unknown> {
  const api = await ctx.getApi();
  return api.getAvatarList();
}

export async function meDeleteAvatar(ctx: OpContext, input: { id: string }): Promise<unknown> {
  const api = await ctx.getApi();
  return api.deleteAvatar(input.id);
}

export async function meReuseAvatar(ctx: OpContext, input: { id: string }): Promise<unknown> {
  const api = await ctx.getApi();
  return api.reuseAvatar(input.id);
}

export async function meStatus(ctx: OpContext, input: { status: string }): Promise<unknown> {
  const normalized = input.status.trim().toLowerCase();
  if (!["online", "offline"].includes(normalized)) {
    throw badRequest('Status must be "online" or "offline"');
  }
  const api = await ctx.getApi();
  return api.updateActiveStatus(normalized === "online");
}

export async function meLastOnline(ctx: OpContext, input: { userId: string }): Promise<unknown> {
  const api = await ctx.getApi();
  return api.lastOnline(input.userId);
}
