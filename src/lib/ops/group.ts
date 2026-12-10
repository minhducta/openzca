// `group` commands, including `group poll`.
import { ReviewPendingMemberRequestStatus } from "zca-js";
import { buildCreatePollOptions, parsePollId, parsePollOptionIds } from "../group-poll.js";
import { assertFilesExist, normalizeMediaInput } from "../media.js";
import { buildGroupsDetailed, listGroupMemberRows } from "../zalo-directory.js";
import { badRequest, notFound, type OpContext } from "./context.js";

type GroupIdInput = { groupId: string };

export async function groupList(ctx: OpContext): Promise<Array<Record<string, unknown>>> {
  const api = await ctx.getApi();
  return buildGroupsDetailed(api);
}

/** Text-mode columns of `group list`. */
export function groupListRows(groups: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return groups.map((item) => ({
    groupId: item.groupId,
    name: item.name,
    totalMember: item.totalMember,
    type: item.type,
  }));
}

export async function groupInfo(ctx: OpContext, input: GroupIdInput): Promise<unknown> {
  const api = await ctx.getApi();
  const data = await api.getGroupInfo(input.groupId);
  return data.gridInfoMap[input.groupId];
}

export async function groupMembers(ctx: OpContext, input: GroupIdInput): Promise<unknown[]> {
  const api = await ctx.getApi();
  return listGroupMemberRows(api, input.groupId);
}

export async function groupCreate(ctx: OpContext, input: { name: string; members: string[] }): Promise<unknown> {
  const api = await ctx.getApi();
  return api.createGroup({ name: input.name, members: input.members });
}

export type GroupPollCreateInput = GroupIdInput & {
  question?: string;
  option?: string[];
  multi?: boolean;
  allowAddOption?: boolean;
  hideVotePreview?: boolean;
  anonymous?: boolean;
  expireMs?: string;
};

export async function groupPollCreate(ctx: OpContext, input: GroupPollCreateInput): Promise<unknown> {
  const pollOptions = buildCreatePollOptions(input);
  const api = await ctx.getApi();
  return api.createPoll(pollOptions, input.groupId);
}

export async function groupPollDetail(ctx: OpContext, input: { pollId: string }): Promise<unknown> {
  const normalizedPollId = parsePollId(input.pollId);
  const api = await ctx.getApi();
  return api.getPollDetail(normalizedPollId);
}

export async function groupPollVote(ctx: OpContext, input: { pollId: string; option?: string[] }): Promise<unknown> {
  const normalizedPollId = parsePollId(input.pollId);
  const optionIds = parsePollOptionIds(input.option);
  const api = await ctx.getApi();
  return api.votePoll(normalizedPollId, optionIds.length === 1 ? optionIds[0] : optionIds);
}

export async function groupPollLock(ctx: OpContext, input: { pollId: string }): Promise<unknown> {
  const normalizedPollId = parsePollId(input.pollId);
  const api = await ctx.getApi();
  return api.lockPoll(normalizedPollId);
}

export async function groupPollShare(ctx: OpContext, input: { pollId: string }): Promise<unknown> {
  const normalizedPollId = parsePollId(input.pollId);
  const api = await ctx.getApi();
  return api.sharePoll(normalizedPollId);
}

export async function groupRename(ctx: OpContext, input: GroupIdInput & { name: string }): Promise<unknown> {
  const api = await ctx.getApi();
  return api.changeGroupName(input.name, input.groupId);
}

export async function groupAvatar(ctx: OpContext, input: GroupIdInput & { file: string }): Promise<unknown> {
  const api = await ctx.getApi();
  const normalizedFile = await ctx.checkLocalPath(normalizeMediaInput(input.file));
  await assertFilesExist([normalizedFile]);
  return api.changeGroupAvatar(normalizedFile, input.groupId);
}

export type GroupSettingsInput = GroupIdInput & {
  lockName?: boolean;
  unlockName?: boolean;
  signAdmin?: boolean;
  noSignAdmin?: boolean;
};

export async function groupSettings(ctx: OpContext, input: GroupSettingsInput): Promise<unknown> {
  if (!input.lockName && !input.unlockName && !input.signAdmin && !input.noSignAdmin) {
    throw badRequest("Provide at least one setting option.");
  }

  const api = await ctx.getApi();
  const current = (await api.getGroupInfo(input.groupId)).gridInfoMap[input.groupId]?.setting;
  if (!current) {
    throw notFound(`Group not found: ${input.groupId}`);
  }

  const payload = {
    blockName: Boolean(current.blockName),
    signAdminMsg: Boolean(current.signAdminMsg),
    setTopicOnly: Boolean(current.setTopicOnly),
    enableMsgHistory: Boolean(current.enableMsgHistory),
    joinAppr: Boolean(current.joinAppr),
    lockCreatePost: Boolean(current.lockCreatePost),
    lockCreatePoll: Boolean(current.lockCreatePoll),
    lockSendMsg: Boolean(current.lockSendMsg),
    lockViewMember: Boolean(current.lockViewMember),
  };

  if (input.lockName) payload.blockName = true;
  if (input.unlockName) payload.blockName = false;
  if (input.signAdmin) payload.signAdminMsg = true;
  if (input.noSignAdmin) payload.signAdminMsg = false;

  return api.updateGroupSettings(payload, input.groupId);
}

export async function groupAddMembers(ctx: OpContext, input: GroupIdInput & { userIds: string[] }): Promise<unknown> {
  return (await ctx.getApi()).addUserToGroup(input.userIds, input.groupId);
}

export async function groupRemoveMembers(ctx: OpContext, input: GroupIdInput & { userIds: string[] }): Promise<unknown> {
  return (await ctx.getApi()).removeUserFromGroup(input.userIds, input.groupId);
}

export async function groupAddDeputy(ctx: OpContext, input: GroupIdInput & { userId: string }): Promise<unknown> {
  return (await ctx.getApi()).addGroupDeputy(input.userId, input.groupId);
}

export async function groupRemoveDeputy(ctx: OpContext, input: GroupIdInput & { userId: string }): Promise<unknown> {
  return (await ctx.getApi()).removeGroupDeputy(input.userId, input.groupId);
}

export async function groupTransfer(ctx: OpContext, input: GroupIdInput & { newOwnerId: string }): Promise<unknown> {
  return (await ctx.getApi()).changeGroupOwner(input.newOwnerId, input.groupId);
}

export async function groupBlock(ctx: OpContext, input: GroupIdInput & { userId: string }): Promise<unknown> {
  return (await ctx.getApi()).addGroupBlockedMember(input.userId, input.groupId);
}

export async function groupUnblock(ctx: OpContext, input: GroupIdInput & { userId: string }): Promise<unknown> {
  return (await ctx.getApi()).removeGroupBlockedMember(input.userId, input.groupId);
}

export async function groupBlocked(ctx: OpContext, input: GroupIdInput): Promise<unknown> {
  const response = await (await ctx.getApi()).getGroupBlockedMember({}, input.groupId);
  return response.blocked_members;
}

export async function groupEnableLink(ctx: OpContext, input: GroupIdInput): Promise<unknown> {
  return (await ctx.getApi()).enableGroupLink(input.groupId);
}

export async function groupDisableLink(ctx: OpContext, input: GroupIdInput): Promise<unknown> {
  return (await ctx.getApi()).disableGroupLink(input.groupId);
}

export async function groupLinkDetail(ctx: OpContext, input: GroupIdInput): Promise<unknown> {
  return (await ctx.getApi()).getGroupLinkDetail(input.groupId);
}

export async function groupJoinLink(ctx: OpContext, input: { linkId: string }): Promise<unknown> {
  return (await ctx.getApi()).joinGroupLink(input.linkId);
}

export async function groupPending(ctx: OpContext, input: GroupIdInput): Promise<unknown> {
  return (await ctx.getApi()).getPendingGroupMembers(input.groupId);
}

/** `success` is true when Zalo reports SUCCESS for the user; the CLI then prints a line instead of `result`. */
export async function groupReview(
  ctx: OpContext,
  input: GroupIdInput & { userId: string; action: string },
): Promise<{ action: "approve" | "deny"; userId: string; success: boolean; result: unknown }> {
  const normalized = input.action.trim().toLowerCase();
  if (!["approve", "deny"].includes(normalized)) {
    throw badRequest('Action must be "approve" or "deny".');
  }

  const api = await ctx.getApi();
  const result = await api.reviewPendingMemberRequest(
    {
      members: input.userId,
      isApprove: normalized === "approve",
    },
    input.groupId,
  );

  return {
    action: normalized as "approve" | "deny",
    userId: input.userId,
    success: result[input.userId] === ReviewPendingMemberRequestStatus.SUCCESS,
    result,
  };
}

export async function groupLeave(ctx: OpContext, input: GroupIdInput): Promise<unknown> {
  return (await ctx.getApi()).leaveGroup(input.groupId);
}

export async function groupDisperse(ctx: OpContext, input: GroupIdInput): Promise<unknown> {
  return (await ctx.getApi()).disperseGroup(input.groupId);
}
