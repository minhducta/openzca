// Sample raw messages shared by the listen output lock test and the msg since tests.
import type { FakeFixture } from "./cli-harness.js";
import { ME } from "./fake-fixture.js";

/**
 * Raw messages as Zalo sends them. The link's URL refuses connections at once: `listen` tries to cache
 * it and fails without touching the network, so its payload keeps the URL and has no local path.
 */
/** Raw messages as Zalo sends them (uidFrom "0" = sent by the logged-in account). */
export const LIVE_MESSAGES: NonNullable<FakeFixture["liveMessages"]> = [
  {
    type: 0,
    data: { msgId: "8001", cliMsgId: "8101", uidFrom: "200", idTo: "0", dName: "Friend A", ts: "1767225600000", msgType: "webchat", content: "hello dm" },
  },
  {
    type: 0,
    data: { msgId: "8002", cliMsgId: "8102", uidFrom: "0", idTo: "200", dName: "Fake Me", ts: "1767225601000", msgType: "webchat", content: "my own reply" },
  },
  {
    type: 1,
    data: {
      msgId: "8003",
      cliMsgId: "8103",
      uidFrom: "201",
      idTo: "300",
      dName: "B in group",
      ts: "1767225602000",
      msgType: "webchat",
      content: "@Fake Me look",
      mentions: [{ uid: ME, pos: 0, len: 8, type: 0 }],
      quote: { ownerId: 200, cliMsgId: 8101, globalMsgId: 8001, cliMsgType: 1, ts: 1767225600000, msg: "hello dm", attach: "", fromD: "Friend A", ttl: 0 },
    },
  },
  {
    type: 1,
    data: {
      msgId: "8004",
      cliMsgId: "8104",
      uidFrom: "0",
      idTo: "300",
      dName: "Fake Me",
      ts: "1767225603000",
      msgType: "chat.recommended",
      content: { action: "recommened.link", title: "A link", href: "http://127.0.0.1:9/page", description: "d", params: "" },
    },
  },
  {
    type: 0,
    data: { msgId: "8005", cliMsgId: "8105", uidFrom: "200", idTo: "0", ts: "1767225604000", msgType: "webchat", content: "   " },
  },
];

