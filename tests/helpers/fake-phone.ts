// The phone's side of the message sync, with made-up conversations: it answers the requests of zca-js with the real
// framing, protobuf and compression. Only the encryption is missing (`plainDecoder`).
import { EventEmitter } from "node:events";
import { zstdCompressSync } from "node:zlib";
import type { ZProto } from "../../vendor/zca-js/src/sync/zproto.js";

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

/** Statuses: 1 active, 2 in background, 3 asks its user, 4 user agreed, 6 user refused, 7 cancelled, 8 busy. */
export type Behaviour =
  | "ok" | "ask" | "refuse" | "ask_and_wait" | "silent" | "stall" | "asleep" | "busy" | "cancel"
  | "refused_by_server" | "lost_download" | "garbage" | "partial" | "nameless_error" | "list_error" | "http_link" | "drop";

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
    bytes(1, m.sender), int(2, m.clientId), int(3, 4), int(4, m.type), int(5, m.ts), int(6, m.globalId), bytes(7, m.content),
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
    decryptMetadata: (chunk: Uint8Array) => ({ plaintext: chunk, sessionRecord: new Uint8Array(1) }),
    decryptMessage: (chunk: Uint8Array) => ({ plaintext: chunk }),
    trapped: false,
    info: { sha256: "fake-decoder-sha256" },
  }) as unknown as ZProto;

export type SyncRequest = {
  syncId: string;
  tempKey: string;
  ussidx: number;
  req: { type: "conversation" | "message"; queries: { partition: string; from: number; to: number }[] };
};
type Emit = (act: string, data: Record<string, unknown>) => void;
export type PhoneOptions = {
  conversations: PhoneConversation[];
  /** One entry per coming request; after that `usual`. */
  script?: Behaviour[];
  usual?: Behaviour;
  /** Pause before the phone reacts to a request. */
  delayMs?: number;
  messagesPerChunk?: number;
};

export function createPhone(options: PhoneOptions) {
  const { conversations, usual = "ok", delayMs = 1, messagesPerChunk = 2_000 } = options;
  const script = [...(options.script ?? [])];
  const files = new Map<string, Buffer>();
  const requests: SyncRequest[] = [];
  const disposed: { syncId: string; reason: number }[] = [];
  const partitionOf = (c: PhoneConversation) => `${c.group ? "group" : "oneone"}/${c.id}`;
  const upload = (syncId: string, idx: number, chunks: Uint8Array[]) => {
    const url = `https://files.example/${syncId}/${idx}`;
    files.set(url, file(chunks.map((chunk) => zstdCompressSync(chunk))));
    return url;
  };

  function react({ syncId, req }: SyncRequest, behaviour: Behaviour, emit: Emit) {
    const status = (value: number) => emit("transfer_status", { syncId, status: value });
    const batch = (idx: number, isLast: boolean, batchType: number, msgUrl: string, partition = "") =>
      emit("upload_batch", { syncId, idx, isLast, err: 0, batchType, msgUrl, scopes: [{ partition }] });
    const failed = (idx: number, isLast: boolean, partitions: string[]) =>
      emit("transfer_error", { syncId, idx, isLast, errorCode: 502, batchType: 1, scopes: partitions.map((partition) => ({ partition })) });

    if (behaviour === "silent" || behaviour === "drop") return;
    if (behaviour === "asleep") return status(2);
    if (behaviour === "busy") return status(8);
    if (behaviour === "cancel") return status(7);
    if (behaviour === "refuse") return [3, 6].forEach(status);
    if (behaviour === "ask_and_wait") return status(3);
    if (behaviour === "ask") [3, 4].forEach(status);
    else status(1);
    if (behaviour === "stall") return;

    if (req.type === "conversation") {
      const { from } = req.queries[0]!;
      const list = conversations
        .map((c) => ({ c, last: c.lastTs ?? Math.max(...c.messages.map((m) => m.ts)) }))
        .filter(({ last }) => last >= from);
      const chunk = Buffer.concat([
        int(1, 1),
        ...list.map(({ c, last }) => bytes(2, Buffer.concat([bytes(1, c.id), int(2, c.group ? 2 : 1), int(4, last)]))),
      ]);
      batch(0, behaviour !== "list_error", 2, upload(syncId, 0, [chunk]));
      if (behaviour === "list_error") failed(1, true, []);
      return;
    }
    batch(0, false, 2, upload(syncId, 0, [int(1, 1)]));
    req.queries.forEach((q, i) => {
      const isLast = i === req.queries.length - 1;
      if (behaviour === "partial" && i === 0) return failed(1, isLast, [q.partition]);
      if (behaviour === "nameless_error" && i === 0) return failed(1, isLast, []);
      if (behaviour === "lost_download" && isLast) return batch(i + 1, true, 1, "https://files.example/lost", q.partition);
      if (behaviour === "http_link" && isLast) return batch(i + 1, true, 1, "http://files.example/plain", q.partition);
      const inRange = conversations.find((c) => partitionOf(c) === q.partition)!.messages.filter((m) => m.ts >= q.from && m.ts <= q.to);
      const chunks: Uint8Array[] = [];
      for (let at = 0; at === 0 || at < inRange.length; at += messagesPerChunk) {
        const messages = inRange.slice(at, at + messagesPerChunk).map((m) => bytes(2, encodeMessage(m)));
        chunks.push(Buffer.concat([int(1, 1), bytes(2, Buffer.concat([bytes(1, q.partition), ...messages]))]));
      }
      const url = upload(syncId, i + 1, chunks);
      if (behaviour === "garbage" && isLast) files.set(url, file([Buffer.from("not zstd")]));
      batch(i + 1, isLast, 1, url, q.partition);
    });
  }

  return {
    requests,
    disposed,
    /** Handles a frame of the sync; what the phone does arrives through `emit`. */
    frame(cmd: number, data: Record<string, unknown>, emit: Emit, onDrop: () => void = () => undefined): { err: number } {
      if (cmd === 591) disposed.push(data as (typeof disposed)[number]);
      if (cmd !== 590) return { err: 0 };
      const request = data as unknown as SyncRequest;
      requests.push(request);
      const behaviour = script.shift() ?? usual;
      if (behaviour === "refused_by_server") return { err: 9 };
      setTimeout(() => (behaviour === "drop" ? onDrop() : react(request, behaviour, emit)), delayMs);
      return { err: 0 };
    },
    fetch: (async (url: unknown, init?: RequestInit) => {
      init?.signal?.throwIfAborted();
      const body = files.get(String(url));
      return body ? new Response(body as unknown as BodyInit) : new Response("", { status: 404 });
    }) as typeof fetch,
    /** Zalo's ids: "ME" is the account, "gone…" is unknown to Zalo, the others get a prefix. */
    resolveIds: async (ids: string[], own: string): Promise<Record<string, string>> =>
      Object.fromEntries(ids.filter((id) => !id.startsWith("gone")).map((id) => [id, id === "ME" ? own : `real-${id}`])),
  };
}
export type FakePhone = ReturnType<typeof createPhone>;

/** The socket, without one. */
export function directLink(phone: FakePhone) {
  const link = new EventEmitter();
  return Object.assign(link, {
    async sendRequest(cmd: number, _subCmd: number, data: Record<string, unknown>) {
      const { err } = phone.frame(cmd, data, (act, event) => link.emit("sync_event", { act, data: event }));
      return { code: err, message: "", data: { err } };
    },
  });
}
