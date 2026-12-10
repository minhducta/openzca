// `zca serve` as a real process (fake zca-js): startup checks, graceful SIGTERM, QR login job.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { makeHome, runCli, spawnCli } from "./helpers/cli-harness.js";
import { baseFixture, ME } from "./helpers/fake-fixture.js";

const TOKEN = "cli-test-token-0123456789";

test("serve refuses unsafe configurations", async (t) => {
  const home = await makeHome(["t"]);
  t.after(() => fs.rm(home, { recursive: true, force: true }));

  const noToken = await runCli(["serve", "--port", "0"], { home, env: { OPENZCA_SERVE_TOKEN: "" } });
  assert.equal(noToken.status, 1);
  assert.match(noToken.stderr, /A token is required/);

  const shortToken = await runCli(["serve", "--port", "0"], { home, env: { OPENZCA_SERVE_TOKEN: "short" } });
  assert.equal(shortToken.status, 1);
  assert.match(shortToken.stderr, /too short/);

  const noAuthPublic = await runCli(["serve", "--host", "0.0.0.0", "--port", "0", "--no-auth"], {
    home,
    env: { OPENZCA_SERVE_TOKEN: "" },
  });
  assert.equal(noAuthPublic.status, 1);
  assert.match(noAuthPublic.stderr, /loopback/);

  const tokenFile = path.join(home, "tokens");
  await fs.writeFile(tokenFile, `${TOKEN}\n`, { mode: 0o644 });
  await fs.chmod(tokenFile, 0o644);
  const readable = await runCli(["serve", "--port", "0", "--token-file", tokenFile], {
    home,
    env: { OPENZCA_SERVE_TOKEN: "" },
  });
  assert.equal(readable.status, 1);
  assert.match(readable.stderr, /readable/);
  assert.ok(!readable.stderr.includes(TOKEN));

  const badProfiles = await runCli(["serve", "--port", "0", "--profiles", "a,b.c"], {
    home,
    env: { OPENZCA_SERVE_TOKEN: TOKEN },
  });
  assert.equal(badProfiles.status, 1);
});

test("SIGTERM finishes in-flight requests, then exits 0", async (t) => {
  const home = await makeHome(["t"]);
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const server = await spawnCli(["serve", "--port", "0"], {
    home,
    fixture: { ...baseFixture, delays: { sendMessage: 700 } },
    env: { OPENZCA_SERVE_TOKEN: TOKEN },
  });
  t.after(() => server.cleanup());
  const [, address] = await server.waitForStderr(/listening on (\S+)/);
  const base = `http://${address}`;
  const headers = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" };

  assert.deepEqual(await (await fetch(`${base}/v1/profiles/t/me/id`, { headers })).json(), { userId: ME });

  const inFlight = fetch(`${base}/v1/profiles/t/msg/send`, {
    method: "POST",
    headers,
    body: JSON.stringify({ threadId: "200", message: "bye" }),
  });
  await new Promise((resolve) => setTimeout(resolve, 200));
  server.child.kill("SIGTERM");
  const reply = await inFlight;
  assert.equal(reply.status, 200);
  assert.deepEqual(await reply.json(), baseFixture.responses!.sendMessage);
  const exit = await server.exited;
  assert.equal(exit.status, 0, server.stderr());
  assert.match(server.stderr(), /SIGTERM received/);
  assert.ok(!server.stderr().includes(TOKEN));
  await assert.rejects(fetch(`${base}/v1/health`));
});

test("QR login job through zca-js (fake)", async (t) => {
  const home = await makeHome(["t", "fresh"], { loggedIn: false });
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ozs-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const socketPath = path.join(dir, "api.sock");
  const server = await spawnCli(["serve", "--socket", socketPath, "--profiles", "fresh"], {
    home,
    fixture: { ...baseFixture, qrScanDelayMs: 300 },
    env: { OPENZCA_SERVE_TOKEN: "" },
  });
  t.after(() => server.cleanup());
  await server.waitForStderr(/listening on/);
  assert.equal((await fs.stat(socketPath)).mode & 0o077, 0);

  const { request } = await import("node:http");
  const send = (method: string, urlPath: string) =>
    new Promise<{ status: number; body: any; text: string }>((resolve, reject) => {
      const req = request({ socketPath, path: urlPath, method }, (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : null, text }));
      });
      req.on("error", reject);
      req.end();
    });

  assert.equal((await send("GET", "/v1/profiles/t/me/id")).status, 403);
  const started = await send("POST", "/v1/profiles/fresh/auth/login");
  assert.equal(started.status, 202, started.text);
  assert.match(started.body.qr, /^data:image\/png;base64,/);
  let job = started.body;
  const deadline = Date.now() + 10_000;
  while (!["done", "failed", "cancelled"].includes(job.status) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    job = (await send("GET", `/v1/profiles/fresh/jobs/${started.body.jobId}`)).body;
  }
  assert.equal(job.status, "done", JSON.stringify(job));
  assert.equal(job.scannedBy, "Fake Scanner");
  assert.equal(job.result.userId, ME);
  const all = JSON.stringify(job);
  assert.ok(!all.includes("FAKE-COOKIE-SECRET") && !all.includes("FAKE-IMEI-SECRET"));
  const creds = path.join(home, "profiles", "fresh", "credentials.json");
  assert.ok((await fs.readFile(creds, "utf8")).includes("FAKE-IMEI-SECRET"));
  assert.deepEqual((await send("GET", "/v1/profiles/fresh/me/id")).body, { userId: ME });

  server.child.kill("SIGINT");
  assert.equal((await server.exited).status, 0);
  await assert.rejects(fs.access(socketPath));
});
