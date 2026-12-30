import { runCheck } from "../check.ts";
import { createEgress } from "../net.ts";

const proxy = process.env.EGRESS_PROXY;
if (!proxy) {
  console.log(JSON.stringify({ check: "config", ok: false, missing: "EGRESS_PROXY" }));
  process.exit(2);
}
process.exit(await runCheck(createEgress(proxy), (line) => console.log(JSON.stringify(line))));
