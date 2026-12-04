import assert from "node:assert/strict";
import test from "node:test";
import {
  createStickerUrlResolver,
  isStickerMessageType,
  parseStickerContent,
  pickStickerImage,
  pickStickerImageUrl,
  stickerMediaUrl,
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
  assert.deepEqual(await resolve(7), { url: "https://s/7.png" });
  assert.deepEqual(await resolve(7), { url: "https://s/7.png" });
  assert.equal(calls, 2);
});

// Shapes returned by getStickersDetail (2026-12): stickerWebpUrl is null, animation is a sprite.
const animated = {
  id: 43524,
  stickerUrl: "https://zalo-api.zadn.vn/api/emoticon/sticker/webpc?eid=43524&size=130",
  stickerSpriteUrl: "https://zalo-api.zadn.vn/api/emoticon/sprite?eid=43524&size=130",
  stickerWebpUrl: null,
  totalFrames: 18,
  duration: 110,
};

test("pickStickerImage returns the sprite of an animated sticker", () => {
  assert.deepEqual(pickStickerImage(animated), {
    url: animated.stickerUrl,
    spriteUrl: animated.stickerSpriteUrl,
    frames: 18,
    frameMs: 110,
  });
  assert.equal(pickStickerImage({ ...animated, duration: 0 })?.frameMs, 100);
});

test("pickStickerImage keeps static stickers and animated WebP as one image", () => {
  assert.deepEqual(pickStickerImage({ ...animated, totalFrames: 0 }), { url: animated.stickerUrl });
  assert.deepEqual(pickStickerImage({ ...animated, totalFrames: 1 }), { url: animated.stickerUrl });
  assert.deepEqual(pickStickerImage({ ...animated, stickerWebpUrl: "https://a/w.webp" }), { url: "https://a/w.webp" });
  assert.equal(pickStickerImage({ stickerSpriteUrl: animated.stickerSpriteUrl, totalFrames: 18 }), undefined);
});

test("stickerMediaUrl caches the sprite when there is one", () => {
  assert.equal(stickerMediaUrl({ id: 1, url: "https://s/1.png", spriteUrl: "https://s/1-sprite.png" }), "https://s/1-sprite.png");
  assert.equal(stickerMediaUrl({ id: 1, url: "https://s/1.png" }), "https://s/1.png");
  assert.equal(stickerMediaUrl({ id: 1 }), undefined);
});
