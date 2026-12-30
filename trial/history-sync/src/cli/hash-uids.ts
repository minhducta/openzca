/**
 * Reads account ids on stdin, one per line, and prints the value of HUB_UID_HASHES. Never prints an id.
 * `… | docker run --rm -i --network none IMAGE node src/cli/hash-uids.ts`
 */
import { randomBytes } from "node:crypto";
import { text } from "node:stream/consumers";
import { hashUid } from "../hub-uids.ts";

const uids = (await text(process.stdin)).split("\n").map((line) => line.trim()).filter(Boolean);
if (uids.every((uid) => /^\d{5,25}$/.test(uid))) {
  const salt = randomBytes(16).toString("hex");
  console.log(JSON.stringify({ salt, hashes: uids.map((uid) => hashUid(salt, uid)) }));
} else {
  console.error(`error: ${uids.length} lines read, not all of them are ids`);
  process.exitCode = 1;
}
