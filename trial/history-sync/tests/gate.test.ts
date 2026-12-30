import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttps } from "node:https";
import { connect, createServer, type AddressInfo, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import { isPublicAddress } from "../src/addresses.ts";
import { createForwarder, createProxy, parseTarget, type ProxyOptions } from "../src/gate.ts";
import { createEgress } from "../src/net.ts";

const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});
async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise((resolve) => server.close(resolve)));
  return (server.address() as AddressInfo).port;
}

test("only public addresses", () => {
  for (const address of [
    "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "127.0.0.1", "127.9.9.9", "169.254.169.254", "0.0.0.0",
    "100.64.0.1", "192.0.0.1", "192.0.2.1", "198.18.0.1", "198.51.100.1", "203.0.113.1", "224.0.0.1", "240.0.0.1", "255.255.255.255",
    "::", "::1", "fe80::1", "fe80::1%eth0", "fc00::1", "fd12::1", "ff02::1", "::ffff:10.0.0.1", "::ffff:8.8.8.8", "64:ff9b::a00:1",
    "2001::1", "2001:db8::1", "2002:a00:1::", "3fff::1", "100::1", "not-an-address", "",
  ]) {
    assert.equal(isPublicAddress(address), false, address);
  }
  for (const address of ["8.8.8.8", "172.15.0.1", "172.32.0.1", "100.128.0.1", "2606:4700::1111", "2400:cb00::1"]) {
    assert.equal(isPublicAddress(address), true, address);
  }
});

test("targets", () => {
  assert.deepEqual(parseTarget("ID.zalo.me:443"), { host: "id.zalo.me", port: 443 });
  assert.deepEqual(parseTarget("[::1]:443"), { host: "::1", port: 443 });
  for (const bad of ["", "host", "host:", ":443", "a b:443", "host:443:1", "[host]:443", "user@host:443", "ho\"st:443"]) {
    assert.equal(parseTarget(bad), null, bad);
  }
});

type Line = Parameters<ProxyOptions["log"]>[0];

async function proxy(options: Partial<ProxyOptions> = {}) {
  const log: Line[] = [];
  const dialled: string[] = [];
  const port = await listen(
    createProxy({
      log: (line) => log.push(line),
      allowClient: async () => true,
      resolve: async () => ["8.8.8.8"],
      ...options,
      connect: (address, to) => {
        dialled.push(`${address}:${to}`);
        return options.connect ? options.connect(address, to) : connect(1, "127.0.0.1");
      },
    }),
  );
  const ask = (target: string) =>
    new Promise<string>((resolve, reject) => {
      const socket = connect(port, "127.0.0.1", () => socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: x\r\n\r\n`));
      let answer = "";
      socket.on("data", (d) => (answer += d)).on("close", () => resolve(answer.split("\r\n")[0]!)).on("error", reject);
    });
  return { port, log, dialled, ask };
}

describe("the proxy refuses", () => {
  for (const [title, target, options, reason] of [
    ["another port", "id.zalo.me:80", {}, "port"],
    ["a private address", "10.0.0.5:443", {}, "address"],
    ["a private IPv6 address", "[fd00::1]:443", {}, "address"],
    ["a name that resolves to loopback", "evil.example:443", { resolve: async () => ["127.0.0.1"] }, "address"],
    ["a name with one private address among public ones", "evil.example:443", { resolve: async () => ["8.8.8.8", "::1"] }, "address"],
    ["a name without an address", "none.example:443", { resolve: async () => [] }, "address"],
    ["a name that does not resolve", "none.example:443", { resolve: async () => Promise.reject(new Error("dns")) }, "dns"],
    ["a client that is not the harness", "id.zalo.me:443", { allowClient: async () => false }, "client"],
    ["an odd target", "a b:443", {}, "bad_target"],
  ] as const) {
    test(title, async () => {
      const { ask, log, dialled } = await proxy(options as Partial<ProxyOptions>);
      const answer = await ask(target);
      assert.ok(!answer.includes(" 200 "), answer);
      assert.deepEqual(dialled, []);
      if (reason !== "bad_target") assert.deepEqual(log.map((l) => [l.ok, l.reason]), [[false, reason]]);
    });
  }

  test("a real name for loopback, with the real resolver", async () => {
    const { ask, dialled } = await proxy({ resolve: undefined });
    assert.match(await ask("localhost:443"), /403/);
    assert.deepEqual(dialled, []);
  });

  test("plain requests", async () => {
    const { port } = await proxy();
    assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 405);
  });
});

describe("fetch and WebSocket", () => {
  let dir = "";
  let tls: { key: Buffer; cert: Buffer };
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "gate-"));
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1",
      "-subj", "/CN=stub", "-keyout", join(dir, "key"), "-out", join(dir, "cert"),
    ], { stdio: "ignore" });
    tls = { key: readFileSync(join(dir, "key")), cert: readFileSync(join(dir, "cert")) };
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  test("both go through the gate, to the address it checked", async () => {
    const server = createHttps(tls, (_req, res) => res.end("hello"));
    const sockets = new WebSocketServer({ server });
    sockets.on("connection", (socket) => socket.send("hi"));
    const upstream = await listen(server);
    let lookups = 0;
    const { port, log, dialled } = await proxy({
      // A name that changes its answer: only the first one, the checked one, may be used.
      resolve: async () => (lookups++ === 0 ? ["8.8.8.8"] : ["8.8.4.4"]),
      connect: () => connect(upstream, "127.0.0.1"),
    });
    const egress = createEgress(`http://127.0.0.1:${port}`);
    // The test certificate is self-signed; only this test looks away.
    const before = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
    try {
      const response = await egress.fetch("https://id.zalo.me/account");
      assert.equal(await response.text(), "hello");
      const message = await new Promise((resolve, reject) => {
        const socket = new WebSocket("wss://ws.chat.zalo.me/", { agent: egress.agent });
        socket.once("message", (data) => (resolve(String(data)), socket.terminate())).once("error", reject);
      });
      assert.equal(message, "hi");
    } finally {
      if (before === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = before;
      server.closeAllConnections();
    }
    assert.deepEqual(dialled, ["8.8.8.8:443", "8.8.4.4:443"]);
    assert.deepEqual(log, [
      { event: "connect", host: "id.zalo.me", ok: true },
      { event: "connect", host: "ws.chat.zalo.me", ok: true },
    ]);
  });
});

test("the forwarder passes bytes both ways", async () => {
  const upstream = await listen(createServer((socket) => socket.once("data", (d) => socket.end(`got ${d}`))));
  const port = await listen(createForwarder("127.0.0.1", upstream));
  const answer = await new Promise((resolve) => {
    let text = "";
    const socket = connect(port, "127.0.0.1", () => socket.write("x"));
    socket.on("data", (d) => (text += d)).on("close", () => resolve(text));
  });
  assert.equal(answer, "got x");
});
