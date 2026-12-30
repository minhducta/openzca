/**
 * The only way out. Node's fetch ignores `agent` and `ws` ignores fetch dispatchers, so both are set
 * here; the container has no other route, so code that forgets them fails instead of leaking.
 */
import type { Agent } from "node:http";
import { HttpsProxyAgent } from "https-proxy-agent";
import { ProxyAgent, fetch as undiciFetch } from "undici";

export type Egress = {
  /** For `ctx.options.polyfill`. */
  fetch: typeof fetch;
  /** For `ctx.options.agent`, which zca-js gives to its WebSocket. */
  agent: Agent;
};

export function createEgress(proxyUrl: string): Egress {
  const dispatcher = new ProxyAgent({ uri: proxyUrl, proxyTunnel: true });
  const proxied = (url: unknown, init?: object) =>
    undiciFetch(url as string, { ...init, dispatcher } as Parameters<typeof undiciFetch>[1]);
  return {
    fetch: proxied as unknown as typeof fetch,
    agent: new HttpsProxyAgent(proxyUrl) as unknown as Agent,
  };
}
