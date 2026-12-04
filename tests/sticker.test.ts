import assert from "node:assert/strict";
import test from "node:test";
import {
  createStickerUrlResolver,
  isStickerMessageType,
  parseStickerContent,
  pickStickerImageUrl,
} from "../src/lib/sticker.ts";

test("parseStickerContent reads the sticker identity", () => {
  assert.deepEqual(parseStickerContent({ id: 100968, catId: 10405, type: 7 }), { id: 100968, catId: 10405, type: 7 });
  assert.deepEqual(parseStickerContent({ id: "21", cate_id: "3" }), { id: 21, catId: 3 });
  assert.equal(parseStickerContent("<non-text:chat.sticker>"), null);
  assert.equal(parseStickerContent({ catId: 1 }), null);
});

test("isStickerMessageType", () => {
  assert.equal(isStickerMessageType("chat.sticker"), true);
  assert.equal(isStickerMessageType("chat.photo"), false);
  assert.equal(isStickerMessageType(undefined), false);
});

test("pickStickerImageUrl prefers webp then static image", () => {
  assert.equal(pickStickerImageUrl({ stickerWebpUrl: "https://a/w.webp", stickerUrl: "https://a/s.png" }), "https://a/w.webp");
  assert.equal(pickStickerImageUrl({ stickerWebpUrl: null, stickerUrl: "https://a/s.png" }), "https://a/s.png");
  assert.equal(pickStickerImageUrl({ stickerUrl: "" }), undefined);
});

test("createStickerUrlResolver caches hits and retries failures", async () => {
  let calls = 0;
  let fail = true;
  const resolve = createStickerUrlResolver(async (id) => {
    calls += 1;
    if (fail) throw new Error("network");
    return [{ id, stickerUrl: `https://s/${id}.png` }];
  });
  assert.equal(await resolve(7), undefined);
  fail = false;
  assert.equal(await resolve(7), "https://s/7.png");
  assert.equal(await resolve(7), "https://s/7.png");
  assert.equal(calls, 2);
});
