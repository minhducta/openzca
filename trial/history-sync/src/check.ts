/**
 * The check without an account: does the login page answer, does the decoder load with code generation
 * blocked, and which decoder is it. It contacts Zalo, so it runs only after the owner's approval.
 */
import { codegenBlocked } from "./codegen.ts";
import { FIREFOX_UA } from "./kinds.ts";
import { loadLoginPage } from "./login.ts";
import type { Egress } from "./net.ts";
import { loadZProto, newContext } from "./zca.ts";

export type CheckLine =
  | { check: "codegen_blocked"; ok: boolean }
  | { check: "login_page"; ok: boolean; version: string | null }
  | { check: "decoder"; ok: boolean; sha256: string | null; bytes: number | null; needs_codegen: boolean };

/** @returns 0 all good, 1 something failed, 3 the decoder needs `new Function`: stop and ask */
export async function runCheck(egress: Egress, print: (line: CheckLine) => void): Promise<0 | 1 | 3> {
  const blocked = codegenBlocked();
  print({ check: "codegen_blocked", ok: blocked });
  if (!blocked) return 1;

  const version = (await loadLoginPage(newContext(egress, FIREFOX_UA), AbortSignal.timeout(20_000)).catch(() => null)) ?? null;
  print({ check: "login_page", ok: version !== null, version });

  let ok = false;
  let needsCodegen = false;
  let sha256: string | null = null;
  let bytes: number | null = null;
  try {
    const zproto = await loadZProto(newContext(egress, FIREFOX_UA), (step, details) => {
      if (step !== "libzproto loaded") return;
      sha256 = typeof details?.sha256 === "string" ? details.sha256 : null;
      bytes = typeof details?.bytes === "number" ? details.bytes : null;
    });
    // Loading only binds the imports; making a key runs the module.
    const pair = zproto.generateKeyPair();
    ok = pair.publicKey.length > 0 && pair.privateKey.length > 0;
  } catch (error) {
    needsCodegen = error instanceof EvalError;
  }
  print({ check: "decoder", ok, sha256, bytes, needs_codegen: needsCodegen });
  if (needsCodegen) return 3;
  return ok && version !== null ? 0 : 1;
}
