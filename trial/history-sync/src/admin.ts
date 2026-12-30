/**
 * The approval command talks to the harness over a Unix socket in a tmpfs only its user can open: it is
 * not reachable over any network.
 */
import { rmSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { Pairing } from "./pairing.ts";

export const adminSocketPath = () => process.env.ADMIN_SOCKET ?? "/run/trial/admin.sock";

export function startAdmin(pairing: Pairing, path: string, onApproved: () => void): Promise<Server> {
  rmSync(path, { force: true });
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://admin");
    let ok = false;
    if (req.method === "POST" && url.pathname === "/approve") {
      ok = pairing.approve(url.searchParams.get("code") ?? "");
      if (ok) onApproved();
    } else if (req.method === "POST" && url.pathname === "/revoke") {
      pairing.revoke();
      ok = true;
    }
    res.writeHead(ok ? 200 : 404).end();
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    const mask = process.umask(0o177);
    server.listen(path, () => resolve(server));
    process.umask(mask);
  });
}

export function callAdmin(path: string, target: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    request({ socketPath: path, path: target, method: "POST" }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    })
      .once("error", reject)
      .end();
  });
}
