// Locks the observable behaviour of CLI commands (stdout, stderr, exit code and the zca-js calls they make)
// so that moving command logic into src/lib/ops cannot change it unnoticed.
//
// The snapshot was recorded from the CLI before the refactor. To re-record after an intended change:
//   UPDATE_CLI_SNAPSHOTS=1 npx tsx --test tests/cli-lock.test.ts
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { makeHome, normalizeOutput, repoRoot, runCli, type FakeFixture } from "./helpers/cli-harness.js";

const SNAPSHOT_PATH = path.join(repoRoot, "tests", "fixtures", "cli-lock.snap.json");
const UPDATE = process.env.UPDATE_CLI_SNAPSHOTS === "1";

const ME = "100000000000000001";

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

type Case = {
  name: string;
  args: string[] | ((home: string) => string[]);
  fixture?: FakeFixture;
  env?: NodeJS.ProcessEnv;
  setup?: (home: string) => Promise<void>;
  loggedIn?: boolean;
};

function withResponses(responses: Record<string, unknown>): FakeFixture {
  return { ...baseFixture, responses: { ...baseFixture.responses, ...responses } };
}

async function writeMedia(home: string): Promise<void> {
  await fs.writeFile(path.join(home, "a.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  await fs.writeFile(path.join(home, "v.mp4"), Buffer.from("fake mp4"));
  await fs.writeFile(path.join(home, "voice.aac"), Buffer.from("fake aac"));
  await fs.writeFile(path.join(home, "doc.txt"), "hello file\n");
  await fs.writeFile(
    path.join(home, "creds.json"),
    JSON.stringify({ imei: "FAKE-IMEI-SECRET", cookie: [{ key: "zpw_sek", value: "FAKE-COOKIE-SECRET" }], userAgent: "fake-agent" }),
  );
}

// Each case runs in a fresh OPENZCA_HOME with profile "t" logged in.
const cases: Case[] = [
  // account
  { name: "account list", args: ["account", "list"] },
  { name: "account current", args: ["account", "current"] },
  { name: "account switch missing", args: ["account", "switch", "nope"] },
  { name: "account add", args: ["account", "add", "shop1"] },
  { name: "account add existing", args: ["account", "add", "t"] },
  { name: "account label", args: ["account", "label", "t", "Main shop"] },
  { name: "account remove", args: ["account", "remove", "t"] },
  // auth
  { name: "auth status", args: ["auth", "status"] },
  { name: "auth status logged out", args: ["auth", "status"], loggedIn: false },
  { name: "auth status login error", args: ["auth", "status"], fixture: { ...baseFixture, loginError: "Session expired" } },
  { name: "auth logout", args: ["auth", "logout"] },
  { name: "auth login qr", args: (home) => ["auth", "login", "--qr-path", path.join(home, "qr.png")], env: { OPENZCA_QR_AUTO_OPEN: "0", OPENZCA_QR_RENDER: "ascii" } },
  { name: "auth login-cred", args: (home) => ["auth", "login-cred", path.join(home, "creds.json")], setup: writeMedia },
  { name: "auth cache-refresh", args: ["auth", "cache-refresh"] },
  { name: "auth cache-info", args: ["auth", "cache-info"] },
  { name: "auth cache-clear", args: ["auth", "cache-clear"] },
  // me
  { name: "me info", args: ["me", "info"] },
  { name: "me info json", args: ["me", "info", "-j"] },
  { name: "me id", args: ["me", "id"] },
  { name: "me id not logged in", args: ["me", "id"], loggedIn: false },
  { name: "me update", args: ["me", "update", "--name", "New Name"] },
  { name: "me update gender", args: ["me", "update", "--gender", "female", "--birthday", "2000-02-03"] },
  { name: "me update none", args: ["me", "update"] },
  { name: "me update bad gender", args: ["me", "update", "--gender", "x"] },
  { name: "me avatar", args: (home) => ["me", "avatar", path.join(home, "a.jpg")], setup: writeMedia },
  { name: "me avatar missing", args: (home) => ["me", "avatar", path.join(home, "missing.jpg")] },
  { name: "me avatars", args: ["me", "avatars", "-j"] },
  { name: "me delete-avatar", args: ["me", "delete-avatar", "a1"] },
  { name: "me reuse-avatar", args: ["me", "reuse-avatar", "a1"] },
  { name: "me status", args: ["me", "status", "online"] },
  { name: "me status bad", args: ["me", "status", "busy"] },
  { name: "me last-online", args: ["me", "last-online", "200"] },
  // msg
  { name: "msg send", args: ["msg", "send", "200", "**hi** there"] },
  { name: "msg send raw", args: ["msg", "send", "200", "**hi**", "--raw"] },
  { name: "msg send group mention", args: ["msg", "send", "300", "hello @Friend A", "-g"] },
  { name: "msg send long", args: ["msg", "send", "200", "x".repeat(5000), "--raw"] },
  {
    name: "msg send reply-message",
    args: [
      "msg", "send", "200", "answer", "--reply-message",
      JSON.stringify({ msgId: "7001", cliMsgId: "7101", uidFrom: "200", idTo: ME, ts: "1767225600000", msgType: "webchat", content: "hi there", ttl: 0 }),
    ],
  },
  { name: "msg send reply-id without db", args: ["msg", "send", "200", "answer", "--reply-id", "7001"] },
  { name: "msg send zalo error", args: ["msg", "send", "200", "hi"], fixture: withResponses({ sendMessage: { __throw: { message: "Zalo said no", code: 114 } } }) },
  { name: "msg analyze-text", args: ["msg", "analyze-text", "200", "**hi**", "-j"] },
  { name: "msg analyze-text group", args: ["msg", "analyze-text", "300", "hi @Friend A", "-g", "-j"] },
  { name: "msg image", args: (home) => ["msg", "image", "200", path.join(home, "a.jpg"), "-m", "caption"], setup: writeMedia },
  { name: "msg image none", args: ["msg", "image", "200"] },
  { name: "msg video fallback", args: (home) => ["msg", "video", "200", path.join(home, "v.mp4")], setup: writeMedia },
  { name: "msg voice", args: (home) => ["msg", "voice", "200", path.join(home, "voice.aac")], setup: writeMedia, fixture: withResponses({ sendVoice: { msgId: 5003 } }) },
  { name: "msg voice none", args: ["msg", "voice", "200"] },
  { name: "msg sticker", args: ["msg", "sticker", "200", "10"] },
  { name: "msg sticker group", args: ["msg", "sticker", "300", "10", "-g"] },
  { name: "msg sticker missing", args: ["msg", "sticker", "200", "11"], fixture: withResponses({ getStickersDetail: [] }) },
  { name: "msg link", args: ["msg", "link", "200", "https://example.test/page"] },
  { name: "msg card", args: ["msg", "card", "200", "201"] },
  { name: "msg react", args: ["msg", "react", "7001", "7101", "200", "HEART"] },
  { name: "msg react emoji group", args: ["msg", "react", "6001", "6101", "300", "👍", "-g"] },
  { name: "msg react none", args: ["msg", "react", "7001", "7101", "200", "NONE"] },
  { name: "msg react bad", args: ["msg", "react", "7001", "7101", "200", "NOPE"] },
  { name: "msg typing", args: ["msg", "typing", "200"] },
  { name: "msg typing group", args: ["msg", "typing", "300", "-g"] },
  { name: "msg forward", args: ["msg", "forward", "fwd text", "200", "201"] },
  { name: "msg delete", args: ["msg", "delete", "7001", "7101", "200", "200", "--only-me"] },
  { name: "msg undo", args: ["msg", "undo", "5001", "5101", "200"] },
  { name: "msg edit", args: ["msg", "edit", "5001", "5101", "200", "edited"] },
  { name: "msg upload", args: (home) => ["msg", "upload", path.join(home, "doc.txt"), "200"], setup: writeMedia },
  { name: "msg upload group", args: (home) => ["msg", "upload", path.join(home, "doc.txt"), "300", "-g"], setup: writeMedia },
  { name: "msg upload none", args: ["msg", "upload", "200"] },
  { name: "msg recent user", args: ["msg", "recent", "200", "-j"] },
  { name: "msg recent user text", args: ["msg", "recent", "200", "-n", "1"] },
  { name: "msg recent group", args: ["msg", "recent", "300", "-g", "-n", "5", "-j"] },
  { name: "msg recent bad source", args: ["msg", "recent", "200", "--source", "x"] },
  { name: "msg recent db empty", args: ["msg", "recent", "200", "--source", "db", "-j"] },
  { name: "msg pin", args: ["msg", "pin", "200"] },
  { name: "msg unpin group", args: ["msg", "unpin", "300", "-g"] },
  { name: "msg list-pins", args: ["msg", "list-pins"] },
  { name: "msg list-pins json", args: ["msg", "list-pins", "-j"] },
  { name: "msg member-info", args: ["msg", "member-info", "200"] },
  { name: "msg member-info json", args: ["msg", "member-info", "200", "-j"] },
  // group
  { name: "group list", args: ["group", "list"] },
  { name: "group list json", args: ["group", "list", "-j"] },
  { name: "group info", args: ["group", "info", "300"] },
  { name: "group members", args: ["group", "members", "300"] },
  { name: "group members json", args: ["group", "members", "300", "-j"] },
  { name: "group members missing", args: ["group", "members", "399", "-j"] },
  { name: "group create", args: ["group", "create", "New group", "200", "201"] },
  { name: "group rename", args: ["group", "rename", "300", "Renamed"] },
  { name: "group avatar", args: (home) => ["group", "avatar", "300", path.join(home, "a.jpg")], setup: writeMedia },
  { name: "group settings", args: ["group", "settings", "300", "--lock-name", "--no-sign-admin"] },
  { name: "group settings none", args: ["group", "settings", "300"] },
  { name: "group settings missing", args: ["group", "settings", "399", "--lock-name"] },
  { name: "group add", args: ["group", "add", "300", "202", "203"] },
  { name: "group remove", args: ["group", "remove", "300", "202"] },
  { name: "group add-deputy", args: ["group", "add-deputy", "300", "200"] },
  { name: "group remove-deputy", args: ["group", "remove-deputy", "300", "200"] },
  { name: "group transfer", args: ["group", "transfer", "300", "200"] },
  { name: "group block", args: ["group", "block", "300", "201"] },
  { name: "group unblock", args: ["group", "unblock", "300", "201"] },
  { name: "group blocked", args: ["group", "blocked", "300"] },
  { name: "group enable-link", args: ["group", "enable-link", "300"] },
  { name: "group disable-link", args: ["group", "disable-link", "300"] },
  { name: "group link-detail", args: ["group", "link-detail", "300"] },
  { name: "group join-link", args: ["group", "join-link", "https://zalo.me/g/abc"] },
  { name: "group pending", args: ["group", "pending", "300"] },
  { name: "group review approve", args: ["group", "review", "300", "200", "approve"] },
  { name: "group review deny other", args: ["group", "review", "300", "201", "deny"] },
  { name: "group review bad", args: ["group", "review", "300", "200", "maybe"] },
  { name: "group leave", args: ["group", "leave", "300"] },
  { name: "group disperse", args: ["group", "disperse", "300"] },
  { name: "group poll create", args: ["group", "poll", "create", "300", "-q", "Lunch?", "-o", "Pho", "-o", "Bun", "--multi", "-j"] },
  { name: "group poll create bad", args: ["group", "poll", "create", "300", "-q", "Lunch?", "-o", "Pho"] },
  { name: "group poll detail", args: ["group", "poll", "detail", "77", "-j"] },
  { name: "group poll vote", args: ["group", "poll", "vote", "77", "-o", "1", "-o", "2"] },
  { name: "group poll lock", args: ["group", "poll", "lock", "77"] },
  { name: "group poll share", args: ["group", "poll", "share", "77", "-j"] },
  { name: "group poll detail bad", args: ["group", "poll", "detail", "abc"] },
  // friend
  { name: "friend list", args: ["friend", "list"] },
  { name: "friend list json", args: ["friend", "list", "-j"] },
  { name: "friend find phone", args: ["friend", "find", "84911", "-j"] },
  { name: "friend find username", args: ["friend", "find", "fb", "-j"] },
  {
    name: "friend find cache fallback",
    args: ["friend", "find", "friend", "-j"],
    fixture: withResponses({ findUserByUsername: { __throw: { message: "not found" } } }),
    setup: async (home) => {
      const dir = path.join(home, "profiles", "t", "cache");
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, "friends.json"), JSON.stringify(baseFixture.responses!.getAllFriends));
    },
  },
  { name: "friend online", args: ["friend", "online", "-j"] },
  { name: "friend online fallback", args: ["friend", "online", "-j"], fixture: withResponses({ getFriendOnlines: { __throw: { message: "bad payload" } } }) },
  { name: "friend recommendations", args: ["friend", "recommendations", "-j"] },
  { name: "friend add", args: ["friend", "add", "202", "-m", "Hi!"] },
  { name: "friend accept", args: ["friend", "accept", "202"] },
  { name: "friend reject", args: ["friend", "reject", "202"] },
  { name: "friend cancel", args: ["friend", "cancel", "202"] },
  { name: "friend sent", args: ["friend", "sent", "-j"] },
  { name: "friend request-status", args: ["friend", "request-status", "202"] },
  { name: "friend remove", args: ["friend", "remove", "202"] },
  { name: "friend alias", args: ["friend", "alias", "200", "Alias A"] },
  { name: "friend remove-alias", args: ["friend", "remove-alias", "200"] },
  { name: "friend aliases", args: ["friend", "aliases", "-j"] },
  { name: "friend block", args: ["friend", "block", "201"] },
  { name: "friend unblock", args: ["friend", "unblock", "201"] },
  { name: "friend block-feed", args: ["friend", "block-feed", "201"] },
  { name: "friend unblock-feed", args: ["friend", "unblock-feed", "201"] },
  { name: "friend boards", args: ["friend", "boards", "300", "-j"] },
  // sticker
  { name: "sticker search", args: ["sticker", "search", "cat", "-n", "5", "--json"] },
  { name: "sticker search fallback", args: ["sticker", "search", "cat", "--json"], fixture: withResponses({ searchSticker: { __throw: { message: "nope" } } }) },
  { name: "sticker search empty", args: ["sticker", "search", "  "] },
  { name: "sticker detail", args: ["sticker", "detail", "10", "--json"] },
  { name: "sticker detail bad", args: ["sticker", "detail", "abc"] },
  // db without data
  { name: "db status", args: ["db", "status", "-j"] },
  { name: "db me info empty", args: ["db", "me", "info"] },
];

// Runs in order in one home: enable the DB, write through sync and sends, then read it back.
const dbScenario: Case[] = [
  { name: "db enable", args: ["db", "enable"] },
  { name: "db sync friends", args: ["db", "sync", "friends", "--json"] },
  { name: "db sync groups", args: ["db", "sync", "groups", "--json"] },
  { name: "db sync chat", args: ["db", "sync", "chat", "200", "-n", "10", "--json"] },
  { name: "db sync group", args: ["db", "sync", "group", "300", "--json"] },
  { name: "db sync chats", args: ["db", "sync", "chats", "-n", "10", "--json"] },
  { name: "db sync all", args: ["db", "sync", "all", "-n", "10", "--json"] },
  { name: "db sync (root)", args: ["db", "sync", "-n", "10", "--json"] },
  { name: "db msg send persists", args: ["msg", "send", "200", "stored text"] },
  { name: "db status after", args: ["db", "status", "--json"] },
  { name: "db status text", args: ["db", "status"] },
  { name: "db me info", args: ["db", "me", "info", "-j"] },
  { name: "db me id", args: ["db", "me", "id"] },
  { name: "db group list", args: ["db", "group", "list", "-j"] },
  { name: "db group info", args: ["db", "group", "info", "300", "-j"] },
  { name: "db group info missing", args: ["db", "group", "info", "399", "-j"] },
  { name: "db group members", args: ["db", "group", "members", "300", "-j"] },
  { name: "db group messages", args: ["db", "group", "messages", "300", "--all", "--oldest-first", "-j"] },
  { name: "db group messages range", args: ["db", "group", "messages", "300", "--from", "1767225600000", "--to", "1767225601000", "-j"] },
  { name: "db contact list", args: ["db", "contact", "list", "-j"] },
  { name: "db contact find", args: ["db", "contact", "find", "Friend", "-j"] },
  { name: "db contact info", args: ["db", "contact", "info", "200", "-j"] },
  { name: "db contact messages", args: ["db", "contact", "messages", "200", "--all", "-j"] },
  { name: "db friend list", args: ["db", "friend", "list", "-j"] },
  { name: "db friend find", args: ["db", "friend", "find", "B", "-j"] },
  { name: "db friend info missing", args: ["db", "friend", "info", "999", "-j"] },
  { name: "db friend messages", args: ["db", "friend", "messages", "200", "--limit", "1", "-j"] },
  { name: "db chat list", args: ["db", "chat", "list", "-j"] },
  { name: "db chat info", args: ["db", "chat", "info", "200", "-j"] },
  { name: "db chat info group", args: ["db", "chat", "info", "300", "-g", "-j"] },
  { name: "db chat messages", args: ["db", "chat", "messages", "200", "--all", "--oldest-first", "-j"] },
  { name: "db chat alias", args: ["db", "chat", "300", "--all", "-j"] },
  { name: "db chat messages bad range", args: ["db", "chat", "messages", "200", "--since", "7d", "--from", "1", "-j"] },
  { name: "db message get", args: ["db", "message", "get", "6001", "-j"] },
  { name: "db message get missing", args: ["db", "message", "get", "nope", "-j"] },
  { name: "db msg recent db", args: ["msg", "recent", "300", "-g", "--source", "db", "-j"] },
  { name: "db msg send reply-id", args: ["msg", "send", "300", "answer", "-g", "--reply-id", "6001"] },
  { name: "db disable", args: ["db", "disable"] },
  { name: "db reset", args: ["db", "reset", "--yes", "--json"] },
];

const ISO_RE = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g;

function normalizeAll(value: string, home: string): string {
  const now = Date.now();
  return normalizeOutput(value, home)
    .replace(ISO_RE, (match) => (match.startsWith("2026-01-01T00:00:00") ? match : "<ISO>"))
    .replace(/\b1\d{12}\b/g, (match) => (Math.abs(Number(match) - now) < 86_400_000 ? "<NOW_MS>" : match))
    .replace(/\b1\d{9}\b/g, (match) => (Math.abs(Number(match) * 1000 - now) < 86_400_000 ? "<NOW_S>" : match))
    .replace(/Done in \d+ms/g, "Done in <N>ms")
    .replace(/"durationMs": \d+/g, '"durationMs": <N>')
    .replace(/durationMs: \d+/g, "durationMs: <N>");
}

type Recorded = { status: number | null; stdout: string; stderr: string; calls: string };

async function runCase(item: Case, home: string): Promise<Recorded> {
  if (item.setup) await item.setup(home);
  const args = typeof item.args === "function" ? item.args(home) : item.args;
  const result = await runCli(["--profile", "t", ...args], {
    home,
    fixture: item.fixture ?? baseFixture,
    env: { PATH: "/usr/bin:/bin", OPENZCA_UPLOAD_LISTENER_CONNECT_TIMEOUT_MS: "2000", ...item.env },
  });
  return {
    status: result.status,
    stdout: normalizeAll(result.stdout, home),
    stderr: normalizeAll(result.stderr, home),
    calls: normalizeAll(result.calls.map((call) => JSON.stringify(call)).join("\n"), home),
  };
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await fn(items[index]);
      }
    }),
  );
  return results;
}

test("CLI output is unchanged (lock snapshot)", { timeout: 600_000 }, async () => {
  const recorded: Record<string, Recorded> = {};
  const homes: string[] = [];
  try {
    const independent = await mapLimit(cases, 6, async (item) => {
      const home = await makeHome(["t"], { loggedIn: item.loggedIn !== false });
      homes.push(home);
      return [item.name, await runCase(item, home)] as const;
    });
    for (const [name, value] of independent) recorded[name] = value;

    const dbHome = await makeHome(["t"]);
    homes.push(dbHome);
    for (const item of dbScenario) {
      recorded[`db scenario: ${item.name}`] = await runCase(item, dbHome);
    }
  } finally {
    await Promise.all(homes.map((home) => fs.rm(home, { recursive: true, force: true })));
  }

  if (UPDATE) {
    await fs.mkdir(path.dirname(SNAPSHOT_PATH), { recursive: true });
    await fs.writeFile(SNAPSHOT_PATH, `${JSON.stringify(recorded, null, 2)}\n`);
    return;
  }

  const expected = JSON.parse(await fs.readFile(SNAPSHOT_PATH, "utf8")) as Record<string, Recorded>;
  assert.deepEqual(Object.keys(recorded).sort(), Object.keys(expected).sort(), "case list changed");
  for (const name of Object.keys(expected)) {
    assert.deepEqual(recorded[name], expected[name], `CLI behaviour changed for: ${name}`);
  }
});
