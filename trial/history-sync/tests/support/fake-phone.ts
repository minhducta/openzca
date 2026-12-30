/**
 * The phone's side of the message sync, with made-up conversations: it answers the requests of zca-js with
 * the real framing, protobuf and compression. Only the encryption is missing (`plainDecoder`).
 */
import { EventEmitter } from "node:events";
import { zstdCompressSync } from "node:zlib";
import type { SyncListener } from "../../src/sync.ts";
import type { ZProto } from "../../src/zca.ts";

export type PhoneMessage = {
  sender: string;
  clientId: string | number;
  globalId: string | number;
  type: number;
  ts: number;
  content: string;
  href?: string;
};
export type PhoneConversation = { id: string; group?: boolean; lastTs?: number; messages: PhoneMessage[] };

/** 1 active, 2 in background, 3 asks its user, 4 user agreed, 5 agreed because of the key, 6 user refused. */
export type Behaviour =
  | "ok"
  | "ask"
  | "refuse"
  | "ask_and_wait"
  | "silent"
  | "stall"
  | "asleep"
  | "busy"
  | "refused_by_server"
  | "lost_download"
  | "garbage"
  | "partial";

// ---- protobuf ----
const varint = (value: number | bigint | string): number[] => {
  const out: number[] = [];
  let v = BigInt(value);
  do {
    out.push(Number(v & 0x7fn) | (v > 0x7fn ? 0x80 : 0));
    v >>= 7n;
  } while (v > 0n);
  return out;
};
const int = (field: number, value: number | string) => Buffer.from([...varint(field << 3), ...varint(value)]);
const bytes = (field: number, value: string | Uint8Array) => {
  const data = Buffer.from(value as string);
  return Buffer.concat([Buffer.from([...varint((field << 3) | 2), ...varint(data.length)]), data]);
};
const encodeMessage = (m: PhoneMessage) =>
  Buffer.concat([
    bytes(1, m.sender),
    int(2, m.clientId),
    int(3, 4),
    int(4, m.type),
    int(5, m.ts),
    int(6, m.globalId),
    bytes(7, m.content),
    ...(m.href ? [bytes(8, bytes(1, bytes(6, m.href)))] : []),
  ]);

const file = (chunks: Uint8Array[]) =>
  Buffer.concat(
    chunks.flatMap((chunk) => {
      const size = Buffer.alloc(4);
      size.writeUInt32LE(chunk.length);
      return [size, Buffer.from(chunk)];
    }),
  );

/** Zalo's decoder without the encryption. */
export const plainDecoder = (): ZProto =>
  ({
    generateKeyPair: () => ({ publicKey: new Uint8Array(32), privateKey: new Uint8Array(32) }),
    decryptMetadata: (chunk: Uint8Array) => ({
      plaintext: chunk,
      sessionRecord: new Uint8Array(1),
      sessionId: new Uint8Array(),
      senderIdentity: new Uint8Array(),
    }),
    decryptMessage: (chunk: Uint8Array) => ({ plaintext: chunk, sessionId: new Uint8Array() }),
    trapped: false,
    info: {},
  }) as unknown as ZProto;

export type SyncRequest = {
  syncId: string;
  tempKey: string;
  ussidx: number;
  req: { type: "conversation" | "message"; queries: { partition: string; from: number; to: number }[] };
};

export function createPhone(conversations: PhoneConversation[]) {
  const files = new Map<string, Buffer>();
  const requests: SyncRequest[] = [];
  const disposed: { syncId: string; reason: number }[] = [];
  /** One entry per coming request; after that `usual`. */
  const script: Behaviour[] = [];
  const partitionOf = (c: PhoneConversation) => `${c.group ? "group" : "oneone"}/${c.id}`;

  function upload(syncId: string, idx: number, chunks: Uint8Array[]) {
    const url = `https://files.example/${syncId}/${idx}`;
    files.set(url, file(chunks.map((chunk) => zstdCompressSync(chunk))));
    return url;
  }

  const phone = {
    conversations,
    requests,
    disposed,
    script,
    usual: "ok" as Behaviour,
    files,
    dispose: (data: { syncId: string; reason: number }) => void disposed.push(data),
    /** @returns the server's answer; what the phone does arrives through `emit` */
    request(data: SyncRequest, emit: (act: string, data: Record<string, unknown>) => void): { err: number } {
      requests.push(data);
      const behaviour = script.shift() ?? phone.usual;
      const { syncId, req, tempKey } = data;
      if (behaviour === "refused_by_server") return { err: 9 };
      const status = (value: number) => emit("transfer_status", { syncId, status: value });
      const batch = (idx: number, isLast: boolean, batchType: number, msgUrl: string, partition = "") =>
        emit("upload_batch", { syncId, idx, isLast, err: 0, batchType, msgUrl, scopes: [{ partition }] });

      setTimeout(() => {
        if (behaviour === "silent") return;
        if (behaviour === "asleep") return status(2);
        if (behaviour === "busy") return status(8);
        if (behaviour === "refuse") return void [status(3), status(6)];
        if (behaviour === "ask_and_wait") return status(3);
        if (tempKey) status(5);
        else if (behaviour === "ask") [3, 4].forEach(status);
        else status(1);
        if (behaviour === "stall") return;

        if (req.type === "conversation") {
          const { from } = req.queries[0]!;
          const list = conversations.map((c) => ({ c, last: c.lastTs ?? Math.max(...c.messages.map((m) => m.ts)) })).filter(({ last }) => last >= from);
          const chunk = Buffer.concat([
            int(1, 1),
            ...list.map(({ c, last }) => bytes(2, Buffer.concat([bytes(1, c.id), int(2, c.group ? 2 : 1), int(4, last)]))),
          ]);
          return batch(0, true, 2, upload(syncId, 0, [chunk]));
        }
        batch(0, false, 2, upload(syncId, 0, [int(1, 1)]));
        const wanted = req.queries.map((q) => ({ q, c: conversations.find((c) => partitionOf(c) === q.partition)! }));
        wanted.forEach(({ q, c }, i) => {
          const isLast = i === wanted.length - 1;
          if (behaviour === "partial" && i === 0) {
            return emit("transfer_error", { syncId, idx: i + 1, isLast, errorCode: 502, batchType: 1, scopes: [{ partition: q.partition }] });
          }
          if (behaviour === "lost_download" && isLast) return batch(i + 1, true, 1, "https://files.example/lost", q.partition);
          const inRange = c.messages.filter((m) => m.ts >= q.from && m.ts <= q.to);
          const chunks: Uint8Array[] = [];
          for (let at = 0; at === 0 || at < inRange.length; at += 2_000) {
            const messages = inRange.slice(at, at + 2_000).map((m) => bytes(2, encodeMessage(m)));
            chunks.push(Buffer.concat([int(1, 1), bytes(2, Buffer.concat([bytes(1, q.partition), ...messages]))]));
          }
          const url = upload(syncId, i + 1, chunks);
          if (behaviour === "garbage" && isLast) files.set(url, file([Buffer.from("not zstd")]));
          batch(i + 1, isLast, 1, url, q.partition);
        });
      }, 1);
      return { err: 0 };
    },
    fetch: (async (url: unknown, init?: RequestInit) => {
      init?.signal?.throwIfAborted();
      const body = files.get(String(url));
      return body ? new Response(body as unknown as BodyInit) : new Response("", { status: 404 });
    }) as typeof fetch,
  };
  return phone;
}
export type FakePhone = ReturnType<typeof createPhone>;

/** The socket, without one. */
export function directLink(phone: FakePhone): SyncListener & EventEmitter {
  const link = new EventEmitter();
  return Object.assign(link, {
    async sendRequest(cmd: number, _subCmd: number, data: Record<string, unknown>) {
      if (cmd === 591) phone.dispose(data as never);
      if (cmd !== 590) return { code: 0, message: "", data: {} };
      const { err } = phone.request(data as never, (act, event) => link.emit("sync_event", { act, data: event }));
      return { code: err, message: "", data: { err } };
    },
  }) as unknown as SyncListener & EventEmitter;
}
