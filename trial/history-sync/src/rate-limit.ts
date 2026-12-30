/** Fixed window counter per client, with a bounded table. */
export function createRateLimit(max: number, windowMs: number, now: () => number = Date.now) {
  const MAX_CLIENTS = 5_000;
  const counts = new Map<string, { from: number; used: number }>();
  return (client: string): boolean => {
    const at = now();
    const entry = counts.get(client);
    if (entry && at - entry.from < windowMs) return ++entry.used <= max;
    if (!entry && counts.size >= MAX_CLIENTS) {
      for (const [key, old] of counts) if (at - old.from >= windowMs) counts.delete(key);
      if (counts.size >= MAX_CLIENTS) return false;
    }
    counts.set(client, { from: at, used: 1 });
    return true;
  };
}
