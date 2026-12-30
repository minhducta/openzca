/** Which addresses the gate may connect to: public ones only. */
import { BlockList, isIP } from "node:net";

const v4 = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  v4.addSubnet(net, bits, "ipv4");
}

/** IPv6 the other way round: only global unicast, so loopback, ULA, link-local, mapped and NAT64 are all out. */
const v6Global = new BlockList();
v6Global.addSubnet("2000::", 3, "ipv6");
const v6Reserved = new BlockList();
for (const [net, bits] of [
  ["2001::", 23], // protocol assignments, Teredo included
  ["2001:db8::", 32],
  ["2002::", 16], // 6to4 carries an IPv4 address
  ["3fff::", 20],
] as const) {
  v6Reserved.addSubnet(net, bits, "ipv6");
}

export function isPublicAddress(address: string): boolean {
  switch (isIP(address)) {
    case 4:
      return !v4.check(address, "ipv4");
    case 6:
      return !address.includes("%") && v6Global.check(address, "ipv6") && !v6Reserved.check(address, "ipv6");
    default:
      return false;
  }
}
