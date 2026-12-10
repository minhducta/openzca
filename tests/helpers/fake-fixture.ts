// Fake zca-js answers shared by the CLI lock test and the HTTP API tests.
import type { FakeFixture } from "./cli-harness.js";

export const ME = "100000000000000001";

export const baseFixture: FakeFixture = {
  ownId: ME,
  responses: {
    fetchAccountInfo: {
      profile: {
        userId: ME,
        displayName: "Fake Me",
        zaloName: "fakeme",
        username: "fakeme",
        avatar: "https://example.test/me.jpg",
        phoneNumber: "84900000000",
        sdob: "1990-01-02",
        gender: 0,
      },
    },
    getAllFriends: [
      { userId: "200", displayName: "Friend A", zaloName: "A", username: "fa", phoneNumber: "84911", isActive: 1 },
      { userId: "201", displayName: "Friend B", zaloName: "B", username: "fb", phoneNumber: "84922", isActive: 0 },
    ],
    getAllGroups: { gridVerMap: { "300": "1" } },
    getGroupInfo: {
      gridInfoMap: {
        "300": {
          groupId: "300",
          name: "Group X",
          totalMember: 2,
          type: 1,
          memberIds: ["200", "201"],
          currentMems: [{ id: "200", dName: "A in group", zaloName: "A" }],
          setting: { blockName: 0, signAdminMsg: 1, joinAppr: 0 },
        },
      },
    },
    getGroupMembersInfo: {
      profiles: {
        "200_0": { id: "200", displayName: "Friend A", zaloName: "A", avatar: "https://example.test/200.jpg", accountStatus: 0 },
        "201_0": { id: "201", displayName: "Friend B", zaloName: "B", avatar: "https://example.test/201.jpg", accountStatus: 0 },
      },
    },
    sendMessage: { message: { msgId: 5001 }, attachment: [] },
    addReaction: { msgIds: [5001] },
    sendSticker: { msgId: 5002 },
    sendTypingEvent: "",
    getStickersDetail: [
      { id: 10, cateId: 20, type: 7, text: "", stickerUrl: "https://example.test/s10.png", stickerWebpUrl: null, stickerSpriteUrl: "https://example.test/s10-sprite.png", totalFrames: 1, duration: 0 },
    ],
    searchSticker: [{ sticker_id: 10, cate_id: 20, type: 7 }],
    getStickers: [10],
    findUser: { uid: "200", display_name: "Friend A", zalo_name: "A", avatar: "https://example.test/200.jpg", gender: 0 },
    findUserByUsername: { uid: "201", display_name: "Friend B", zalo_name: "B", avatar: "https://example.test/201.jpg" },
    getFriendOnlines: { onlines: [{ userId: "200", status: "" }] },
    getGroupChatHistory: {
      groupMsgs: [
        { msgId: "6001", cliMsgId: "6101", uidFrom: "200", dName: "A in group", idTo: "300", ts: "1767225600000", msgType: "webchat", content: "hello group" },
        { msgId: "6002", cliMsgId: "6102", uidFrom: ME, idTo: "300", ts: "1767225660000", msgType: "webchat", content: "reply" },
      ],
    },
    getPinConversations: { conversations: ["200", "g300"] },
    getUserInfo: { changed_profiles: { "200_0": { userId: "200", displayName: "Friend A" } } },
    getGroupBlockedMember: { blocked_members: [{ id: "201" }] },
    reviewPendingMemberRequest: { "200": 0 },
    getFriendRecommendations: { recommItems: [{ dataInfo: { userId: "202" } }] },
    getPollDetail: { poll_id: 77, question: "Q?" },
    uploadAttachment: [{ fileType: "others", fileUrl: "https://example.test/voice.aac", fileId: "f1" }],
  },
  oldMessages: {
    user: [
      { threadId: "200", type: 0, data: { msgId: "7001", cliMsgId: "7101", uidFrom: "200", ts: "1767225600000", msgType: "webchat", content: "hi there" } },
      { threadId: "201", type: 0, data: { msgId: "7002", cliMsgId: "7102", uidFrom: "201", ts: "1767225610000", msgType: "webchat", content: "other chat" } },
    ],
    group: [
      { threadId: "300", type: 1, data: { msgId: "6001", cliMsgId: "6101", uidFrom: "200", dName: "A in group", ts: "1767225600000", msgType: "webchat", content: "hello group" } },
    ],
  },
};
