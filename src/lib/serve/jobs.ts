// In-memory jobs for long operations (db sync, QR login). Jobs do not survive a restart.
import crypto from "node:crypto";

export type JobStatus = "pending" | "running" | "qr" | "scanned" | "done" | "failed" | "cancelled";

export type JobView = {
  jobId: string;
  kind: string;
  profile: string;
  status: JobStatus;
  createdAt: string;
  updatedAt: string;
  progress: string[];
  qr?: string;
  qrUpdatedAt?: string;
  scannedBy?: string;
  /** DELETE was called; the job ends as "cancelled" once its work has stopped. */
  cancelRequested?: boolean;
  result?: unknown;
  error?: { code: string; message: string };
  /** history-preview: what is known so far, without the references. */
  history?: unknown;
};

/** Data a job keeps beside its result: shown in the view, dropped when the job is cancelled or fails. */
export type JobAttachment = { view(): unknown; drop(): void };

const MAX_PROGRESS_LINES = 200;

export class Job {
  readonly id = crypto.randomUUID();
  readonly controller = new AbortController();
  status: JobStatus = "pending";
  readonly createdAt = new Date();
  updatedAt = new Date();
  progress: string[] = [];
  qr?: string;
  qrUpdatedAt?: Date;
  scannedBy?: string;
  cancelRequested = false;
  result?: unknown;
  error?: { code: string; message: string };
  finishedAt?: number;
  shuttingDown = false;
  history?: JobAttachment;
  /** How long the finished job is kept, when not as long as the others. */
  ttlMs?: number;
  done!: Promise<void>;

  constructor(
    readonly kind: string,
    readonly profile: string,
  ) {}

  get finished(): boolean {
    return this.status === "done" || this.status === "failed" || this.status === "cancelled";
  }

  update(patch: Partial<Pick<Job, "status" | "qr" | "scannedBy">>): void {
    if (this.finished) return;
    if (patch.qr !== undefined) this.qrUpdatedAt = new Date();
    Object.assign(this, patch);
    this.updatedAt = new Date();
  }

  log(line: string): void {
    this.progress.push(line);
    if (this.progress.length > MAX_PROGRESS_LINES) {
      this.progress.splice(0, this.progress.length - MAX_PROGRESS_LINES);
    }
    this.updatedAt = new Date();
  }

  view(): JobView {
    return {
      jobId: this.id,
      kind: this.kind,
      profile: this.profile,
      status: this.status,
      createdAt: this.createdAt.toISOString(),
      updatedAt: this.updatedAt.toISOString(),
      progress: [...this.progress],
      ...(this.qr ? { qr: this.qr, qrUpdatedAt: this.qrUpdatedAt?.toISOString() } : {}),
      ...(this.scannedBy ? { scannedBy: this.scannedBy } : {}),
      ...(this.cancelRequested && !this.finished ? { cancelRequested: true } : {}),
      ...(this.status === "done" ? { result: this.result } : {}),
      ...(this.error ? { error: this.error } : {}),
      ...(this.history ? { history: this.history.view() } : {}),
    };
  }
}

export class JobStore {
  private readonly jobs = new Map<string, Job>();
  private readonly sweeper: NodeJS.Timeout;

  constructor(private readonly ttlMs: number) {
    this.sweeper = setInterval(() => this.sweep(), Math.min(ttlMs, 60_000));
    this.sweeper.unref();
  }

  /** Starts `runner`; its result or error ends the job. */
  start(
    kind: string,
    profile: string,
    runner: (job: Job) => Promise<unknown>,
    toError: (error: unknown) => { code: string; message: string },
  ): Job {
    const job = new Job(kind, profile);
    this.jobs.set(job.id, job);
    job.status = "running";
    job.done = (async () => {
      try {
        const result = await runner(job);
        job.result = result;
        job.status = "done";
      } catch (error) {
        if (job.shuttingDown) {
          job.status = "failed";
          job.error = { code: "unavailable", message: "Server shutting down." };
        } else if (job.cancelRequested) {
          job.status = "cancelled";
          job.error = { code: "cancelled", message: "Cancelled." };
        } else {
          job.status = "failed";
          job.error = toError(error);
        }
        job.history?.drop();
      } finally {
        job.qr = job.status === "done" ? undefined : job.qr;
        job.updatedAt = new Date();
        job.finishedAt = Date.now();
      }
    })();
    return job;
  }

  get(id: string): Job | undefined {
    const job = this.jobs.get(id);
    if (!job || !this.expired(job)) return job;
    this.jobs.delete(id);
    return undefined;
  }

  /** Forgets a finished job. */
  remove(job: Job): void {
    if (job.finished) this.jobs.delete(job.id);
  }

  private expired(job: Job): boolean {
    return job.finishedAt !== undefined && Date.now() - job.finishedAt > (job.ttlMs ?? this.ttlMs);
  }

  /** The unfinished job of this kind for the profile, if any. */
  running(kind: string, profile: string): Job | undefined {
    for (const job of this.jobs.values()) {
      if (job.kind === kind && job.profile === profile && !job.finished) return job;
    }
    return undefined;
  }

  list(profile: string): Job[] {
    return Array.from(this.jobs.values()).filter((job) => job.profile === profile && !this.expired(job));
  }

  /** Asks the job to stop; it keeps its slot (and status) until its work has really stopped. */
  cancel(job: Job): void {
    if (job.finished || job.cancelRequested) return;
    job.cancelRequested = true;
    job.updatedAt = new Date();
    job.history?.drop();
    job.controller.abort(new Error("cancelled"));
  }

  /** Cancels every unfinished job and waits (bounded by the caller) for them to settle. */
  async shutdown(): Promise<void> {
    clearInterval(this.sweeper);
    const running = Array.from(this.jobs.values()).filter((job) => !job.finished);
    for (const job of running) {
      job.shuttingDown = true;
      job.controller.abort(new Error("shutdown"));
    }
    await Promise.allSettled(running.map((job) => job.done));
  }

  private sweep(): void {
    for (const [id, job] of this.jobs) {
      if (this.expired(job)) this.jobs.delete(id);
    }
  }
}
