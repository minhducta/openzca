// Scripted stand-in for zca-js used by tests. Never talks to Zalo.
//
// OPENZCA_FAKE_API   path of a JSON fixture:
//   { "ownId": "…", "responses": { "<method>": value | [value, …] | {"__throw": {"message","code"}} },
//     "oldMessages": { "user": [ … ], "group": [ … ] }, "loginError": "…", "qrImage": "<base64>",
//     "liveMessages": [ {"type": 0|1, "data": { …raw message… }} ] }
//   oldMessages: each stream oldest first, as one page or as a list of pages (see old-messages.mjs).
//   liveMessages are emitted as "message" events (built like zca-js does) after the listener connects.
//   An array answers successive calls (the last item repeats). Missing methods answer {"ok":true}.
//   "ignored551Count": n is what the listener reports as ignored frames of command 551.
//   "phone": { "conversations": […], … } is the phone of helpers/fake-phone.ts, for the history sync. "live": a raw
//   message that arrives with every request to it.
//   "delays": { "<method>": ms } makes a method answer after a pause.
// OPENZCA_FAKE_LOG   file that receives one JSON line per call: {"method","args"}.
import fs from "node:fs";
import { EventEmitter } from "node:events";
import { ThreadType, LoginQRCallbackEventType, ZaloApiError, UserMessage, GroupMessage } from "zca-js";
import { createPhone } from "../../helpers/fake-phone.ts";
import { oldMessagesPage } from "./old-messages.mjs";

export * from "zca-js";

function loadFixture() {
  const file = process.env.OPENZCA_FAKE_API;
  if (!file) return {};
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function record(method, args) {
  const file = process.env.OPENZCA_FAKE_LOG;
  if (!file) return;
  let serialised;
  try {
    serialised = JSON.stringify({ method, args }, (_key, value) =>
      typeof value === "bigint" ? value.toString() : value,
    );
  } catch {
    serialised = JSON.stringify({ method, args: "[unserialisable]" });
  }
  fs.appendFileSync(file, `${serialised}\n`);
}

const callCounts = new Map();

function answer(fixture, method) {
  const responses = fixture.responses ?? {};
  if (!(method in responses)) return { ok: true };
  let value = responses[method];
  if (Array.isArray(value) && value.length > 0 && fixture.sequences?.includes(method)) {
    const index = callCounts.get(method) ?? 0;
    callCounts.set(method, index + 1);
    value = value[Math.min(index, value.length - 1)];
  }
  if (value && typeof value === "object" && !Array.isArray(value) && value.__throw) {
    const error = new ZaloApiError(value.__throw.message ?? "fake error", value.__throw.code ?? null);
    throw error;
  }
  return structuredClone(value);
}

class FakeListener extends EventEmitter {
  constructor(fixture, phone) {
    super();
    this.phone = phone;
    this.fixture = fixture;
    this.started = false;
    this.ignored551Count = fixture.ignored551Count ?? 0;
  }

  start(options) {
    record("listener.start", [options ?? null]);
    if (this.started) throw new Error("Listener already started");
    this.started = true;
    setImmediate(() => {
      this.emit("connected");
      const ownId = this.fixture.ownId ?? "100000000000000001";
      for (const live of this.fixture.liveMessages ?? []) {
        const data = structuredClone(live.data);
        const message = live.type === ThreadType.Group ? new GroupMessage(ownId, data) : new UserMessage(ownId, data);
        this.emit("message", message);
      }
    });
  }

  stop() {
    record("listener.stop", []);
    if (!this.started) return;
    this.started = false;
    setImmediate(() => this.emit("closed", 1000, ""));
  }

  async sendRequest(cmd, _subCmd, data) {
    if (!this.started) throw new ZaloApiError("Listener is not connected");
    record("listener.sendRequest", [cmd, { req: data.req, reason: data.reason }]);
    const { err } = this.phone.frame(
      cmd,
      data,
      (act, event) => this.emit("sync_event", { act, data: event }),
      () => this.emit("disconnected", 1006, ""),
    );
    const { live } = this.fixture.phone;
    if (cmd === 590 && live) this.emit("message", new UserMessage(this.fixture.ownId ?? "100000000000000001", structuredClone(live)));
    return { code: err, message: "", data: { err } };
  }

  requestOldMessages(threadType, lastId) {
    record("listener.requestOldMessages", [threadType, lastId ?? null]);
    const key = threadType === ThreadType.Group ? "group" : "user";
    const messages = oldMessagesPage(this.fixture.oldMessages?.[key] ?? [], lastId);
    const delay = Number(this.fixture.delays?.["listener.requestOldMessages"] ?? 0);
    const emit = () => this.emit("old_messages", structuredClone(messages), threadType);
    if (delay > 0) setTimeout(emit, delay);
    else setImmediate(emit);
  }
}

function createFakeApi(fixture) {
  const phone = createPhone(fixture.phone ?? { conversations: [] });
  const listener = new FakeListener(fixture, phone);
  const custom = new Map();
  const specials = {
    listener,
    getOwnId: () => fixture.ownId ?? "100000000000000001",
    getContext: () => ({
      imei: "FAKE-IMEI-SECRET",
      userAgent: "fake-agent",
      language: "vi",
      uid: fixture.ownId ?? "100000000000000001",
      secretKey: "FAKE-SECRET-KEY",
      options: { logging: false, polyfill: phone.fetch },
    }),
    ...(fixture.phone
      ? { decryptGlobalID: async (ids) => ({ data: await phone.resolveIds(ids, fixture.ownId ?? "100000000000000001") }) }
      : {}),
    getCookie: () => ({
      toJSON: () => ({ cookies: [{ key: "zpw_sek", value: "FAKE-COOKIE-SECRET" }] }),
    }),
    custom: (name, callback) => {
      record("custom", [name]);
      custom.set(name, callback);
    },
  };

  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (typeof prop !== "string" || prop === "then") return undefined;
        if (prop in specials) return specials[prop];
        if (custom.has(prop)) {
          return async (...args) => {
            record(prop, args);
            return answer(fixture, prop);
          };
        }
        return async (...args) => {
          record(prop, args);
          const delay = Number(fixture.delays?.[prop] ?? 0);
          if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
          return answer(fixture, prop);
        };
      },
    },
  );
}

export class Zalo {
  constructor(options = {}) {
    this.options = options;
  }

  async login(credentials) {
    const fixture = loadFixture();
    record("login", [{ selfListen: Boolean(this.options.selfListen), hasCookie: Boolean(credentials?.cookie) }]);
    if (fixture.loginError) {
      throw new ZaloApiError(fixture.loginError, null);
    }
    return createFakeApi(fixture);
  }

  async loginQR(options = {}, callback) {
    const fixture = loadFixture();
    record("loginQR", [{ qrPath: options.qrPath ?? null }]);
    const image =
      fixture.qrImage ??
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    let aborted = false;
    if (callback) {
      await callback({
        type: LoginQRCallbackEventType.QRCodeGenerated,
        data: { code: "fake-qr-code", image, options: {}, token: "t" },
        actions: {
          saveToFile: async (qrPath) => {
            fs.writeFileSync(qrPath ?? "qr.png", Buffer.from(image, "base64"));
          },
          retry: () => undefined,
          abort: () => {
            aborted = true;
          },
        },
      });
      const delay = Number(fixture.qrScanDelayMs ?? 0);
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      if (aborted) throw new Error("QR login aborted");
      if (fixture.qrDeclined) {
        await callback({ type: LoginQRCallbackEventType.QRCodeDeclined, data: { code: "fake-qr-code" }, actions: {} });
        throw new Error("QR login declined");
      }
      await callback({
        type: LoginQRCallbackEventType.QRCodeScanned,
        data: { avatar: "", display_name: "Fake Scanner" },
        actions: {},
      });
      await callback({
        type: LoginQRCallbackEventType.GotLoginInfo,
        data: { imei: "FAKE-IMEI-SECRET", cookie: [{ key: "zpw_sek", value: "FAKE-COOKIE-SECRET" }], userAgent: "fake-agent" },
        actions: null,
      });
    }
    return createFakeApi(fixture);
  }
}

export { createFakeApi as __createFakeApi };
