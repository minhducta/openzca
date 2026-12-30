/**
 * A sync of 50 000 messages, measured from outside: prints the peak memory of this process, which holds the
 * harness's side AND the fake phone with all its files, so the harness alone needs less.
 *   node tests/load/memory.ts [messages]
 */
import { createHasher, readReference, type Reference } from "../../src/history.ts";
import { compare, describeHistory } from "../../src/measure.ts";
import { syncHistory } from "../../src/sync.ts";
import { createPhone, directLink, plainDecoder, type PhoneConversation } from "../support/fake-phone.ts";

const total = Number(process.argv[2] ?? 50_000);
const PER_CONVERSATION = 250;
const LIMIT_MIB = 2_048;
const now = Date.now();

// One conversation is much larger than the others, as in a busy group.
const sizes = [Math.floor(total / 5)];
while (sizes.reduce((a, b) => a + b, 0) < total) sizes.push(Math.min(PER_CONVERSATION, total - sizes.reduce((a, b) => a + b, 0)));
const conversations: PhoneConversation[] = sizes.map((size, c) => ({
  id: `NOISED-CONVERSATION-${c}`,
  group: c % 4 === 0,
  messages: Array.from({ length: size }, (_, i) => ({
    sender: i % 2 ? "ME" : `NOISED-${c}-${i % 20}`,
    clientId: 1_760_000_000_000 + c * 100_000 + i,
    globalId: `7${String(c).padStart(6, "0")}${String(i).padStart(9, "0")}`,
    type: i % 8 === 0 ? 3 : 0,
    ts: now - 60_000 - i * 20_000,
    content: i % 8 === 0 ? "" : `tin nhắn số ${c}/${i} `.repeat(12),
    href: i % 8 === 0 ? `https://photos.example/${c}/${i}/${"x".repeat(120)}.jpg` : undefined,
  })),
}));

const phone = createPhone(conversations);
const hash = createHasher();
const startedAt = Date.now();
const { report, history } = await syncHistory({
  source: {
    uid: "42",
    ctx: { cookie: { getCookieString: async () => "" }, userAgent: "t", options: { logging: false } } as never,
    listener: directLink(phone),
    zproto: plainDecoder(),
    fetch: phone.fetch,
    resolveIds: async (ids) => Object.fromEntries(ids.map((id) => [id, id === "ME" ? "42" : `real-${id}`])),
  },
  from: now - 30 * 24 * 3_600_000,
  tempKey: null,
  waitMs: 0,
  hash,
  signal: new AbortController().signal,
});
if (!history) throw new Error(`the sync failed: ${report.messages?.error ?? report.list.error}`);
const references = conversations.flatMap((c) =>
  c.messages.slice(0, 100).map((m) =>
    readReference(
      { threadId: `real-${c.id}`, isSelf: m.sender === "ME", data: { msgId: String(m.globalId), cliMsgId: String(m.clientId), ts: m.ts, msgType: m.type ? "chat.photo" : "webchat", content: m.type ? { href: m.href } : m.content } },
      c.group ? "group" : "direct",
      hash,
    ),
  ),
) as Reference[];
const { messages } = describeHistory(history);
const { comparable, matched, by_time_and_hash } = compare(history, references, new Set());
const peak = Math.round(process.resourceUsage().maxRSS / 1024);
const ok = messages === total && matched === comparable && by_time_and_hash === comparable && comparable > 100 && peak < LIMIT_MIB;
console.log(JSON.stringify({ ok, messages, comparable, matched, seconds: (Date.now() - startedAt) / 1000, peak_mib: peak, limit_mib: LIMIT_MIB }));
process.exitCode = ok ? 0 : 1;
