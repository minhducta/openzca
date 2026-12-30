/** Run inside the harness container: `node src/cli/pair.ts approve CODE` or `… revoke`. Prints no secret. */
import { adminSocketPath, callAdmin } from "../admin.ts";

const [command, code] = process.argv.slice(2);
const finish = (exitCode: number, line: string) => {
  console.log(line);
  process.exitCode = exitCode;
};

try {
  if (command === "approve" && /^[A-Za-z0-9]{6}$/.test(code ?? "")) {
    const ok = await callAdmin(adminSocketPath(), `/approve?code=${code}`);
    if (ok) finish(0, "approved: the browser showing this code is let in, any other browser is out");
    else finish(1, "refused: no browser is waiting with this code (wrong, used, or older than 60 minutes)");
  } else if (command === "revoke" && code === undefined) {
    await callAdmin(adminSocketPath(), "/revoke");
    finish(0, "revoked: no browser is let in until a new code is approved");
  } else {
    finish(2, "usage: node src/cli/pair.ts approve CODE | revoke");
  }
} catch {
  finish(3, "error: the harness does not answer on its admin socket");
}
