// Per-profile scheduling: writes run one at a time with a minimum gap between starts, reads run with
// a concurrency cap. Profiles never wait on each other.
import { HttpError } from "./errors.js";

class SerialLane {
  private tail: Promise<void> = Promise.resolve();
  private pending = 0;
  private lastStart = 0;

  constructor(
    private readonly intervalMs: number,
    private readonly maxPending: number,
  ) {}

  get size(): number {
    return this.pending;
  }

  run<T>(task: () => Promise<T>): Promise<T> {
    if (this.pending >= this.maxPending) {
      throw new HttpError("rate_limited", "Too many queued writes for this profile.", { "Retry-After": "1" });
    }
    this.pending += 1;
    const result = this.tail.then(async () => {
      const wait = this.lastStart + this.intervalMs - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      this.lastStart = Date.now();
      try {
        return await task();
      } finally {
        this.pending -= 1;
      }
    });
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  idle(): Promise<void> {
    return this.tail;
  }
}

class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    this.active += 1;
    try {
      return await task();
    } finally {
      this.active -= 1;
      this.waiters.shift()?.();
    }
  }
}

export type LaneKind = "read" | "write";

export class ProfileScheduler {
  private readonly writes = new Map<string, SerialLane>();
  private readonly reads = new Map<string, Semaphore>();

  constructor(
    private readonly options: { writeIntervalMs: number; queueMax: number; readConcurrency: number },
  ) {}

  run<T>(profile: string, lane: LaneKind, task: () => Promise<T>): Promise<T> {
    if (lane === "write") {
      let serial = this.writes.get(profile);
      if (!serial) {
        serial = new SerialLane(this.options.writeIntervalMs, this.options.queueMax);
        this.writes.set(profile, serial);
      }
      return serial.run(task);
    }
    let semaphore = this.reads.get(profile);
    if (!semaphore) {
      semaphore = new Semaphore(this.options.readConcurrency);
      this.reads.set(profile, semaphore);
    }
    return semaphore.run(task);
  }

  queuedWrites(profile: string): number {
    return this.writes.get(profile)?.size ?? 0;
  }

  /** Resolves when every write lane is empty. */
  async idle(): Promise<void> {
    await Promise.all(Array.from(this.writes.values()).map((lane) => lane.idle()));
  }
}

/** A plain async mutex (one history crawl per profile at a time). */
export class Mutex {
  private tail: Promise<void> = Promise.resolve();

  async acquire(): Promise<() => void> {
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const previous = this.tail;
    this.tail = previous.then(() => next);
    await previous;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      release();
    };
  }
}
