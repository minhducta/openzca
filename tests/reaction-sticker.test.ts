import assert from "node:assert/strict";
import test from "node:test";

import { reactionIconNames, reactionLine } from "../src/lib/reaction.ts";
import { stickerIdsOf, stickerSummary } from "../src/lib/sticker.ts";

const names = reactionIconNames({ HEART: "/-heart", LIKE: "/-strong", NONE: "" });

test("reactionLine: DM reaction from a contact", () => {
  const line = reactionLine(
    {
      threadId: "7234",
      isSelf: false,
      isGroup: false,
      data: {
        msgId: "900",
        cliMsgId: "901",
        uidFrom: "7234",
        idTo: "1999",
        dName: "Chị Lan",
        ts: "1764720000123",
        content: { rMsg: [{ gMsgID: "7300000000000000001", cMsgID: "1764710000000", msgType: 1 }], rIcon: "/-heart", rType: 5, source: 6 },
      },
    },
    names,
  );
  assert.ok(line);
  assert.equal(line.kind, "reaction");
  assert.equal(line.threadId, "7234");
  assert.equal(line.senderId, "7234");
  assert.equal(line.senderName, "Chị Lan");
  assert.equal(line.icon, "/-heart");
  assert.equal(line.iconName, "HEART");
  assert.equal(line.timestamp, 1764720000123);
  assert.deepEqual(line.targets, [{ msgId: "7300000000000000001", cliMsgId: "1764710000000" }]);
  assert.equal(line.metadata.chatType, "user");
});

test("reactionLine: removal keeps the empty icon; group and numeric ids", () => {
  const line = reactionLine(
    {
      threadId: "5550001",
      isSelf: true,
      isGroup: true,
      data: { uidFrom: "1999", idTo: "5550001", ts: 1764720000, content: { rMsg: [{ gMsgID: 42, cMsgID: 0 }], rIcon: "" } },
    },
    names,
  );
  assert.ok(line);
  assert.equal(line.icon, "");
  assert.equal(line.iconName, "NONE");
  assert.equal(line.isGroup, true);
  assert.equal(line.isSelf, true);
  assert.equal(line.timestamp, 1764720000000);
  assert.deepEqual(line.targets, [{ msgId: "42" }]);
});

test("reactionLine: no target message → null", () => {
  assert.equal(
    reactionLine({ threadId: "1", isSelf: false, isGroup: false, data: { uidFrom: "1", content: { rMsg: [], rIcon: "/-heart" } } }),
    null,
  );
});

test("stickerSummary: static and animated stickers", () => {
  assert.deepEqual(
    stickerSummary({ id: 21, cateId: 10, type: 7, text: "hi", stickerUrl: "https://s/21.png", stickerWebpUrl: "https://s/21.webp" }),
    { id: 21, cateId: 10, type: 7, text: "hi", url: "https://s/21.webp" },
  );
  assert.deepEqual(
    stickerSummary({ id: 22, cateId: 10, type: 7, stickerUrl: "https://s/22.png", stickerSpriteUrl: "https://s/22-sprite.png", totalFrames: 8, duration: 80 }),
    { id: 22, cateId: 10, type: 7, url: "https://s/22.png", spriteUrl: "https://s/22-sprite.png", frames: 8, frameMs: 80 },
  );
  assert.equal(stickerSummary({ id: 23 }), null);
  assert.equal(stickerSummary({ id: 24, text: "[^10389.24^]", stickerUrl: "https://s/24.png" })?.text, undefined);
});

test("stickerIdsOf: StickerBasic list, ids and strings, deduplicated", () => {
  assert.deepEqual(stickerIdsOf([{ sticker_id: 5, cate_id: 1, type: 7 }, { sticker_id: 5 }, { sticker_id: 6 }]), [5, 6]);
  assert.deepEqual(stickerIdsOf([7, "8", "x", 0]), [7, 8]);
  assert.deepEqual(stickerIdsOf(null), []);
});
