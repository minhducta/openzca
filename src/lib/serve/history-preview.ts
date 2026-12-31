// `POST …/history/preview`: a job that collects references to old messages from the phone (no text, no names). The
// work runs in the profile's `zca listen`, which owns the WebSocket; the references live in this process, in memory.
import {
  checkHistorySyncRequest,
  HistorySyncError,
  type HistoryConversation,
  type HistorySyncRequest,
  type HistorySyncState,
} from "../history-sync/sync.js";
import type { HistoryReference } from "../history-sync/reference.js";
import { getListenerIpcInfo, hasListenerCapability, runHistorySyncViaListenerIpc } from "../listener-ipc-client.js";
import { HttpError } from "./errors.js";
import type { Job, JobAttachment, JobStore } from "./jobs.js";

export const HISTORY_PREVIEW_KIND = "history-preview";
const PAGE_SIZE = 1_000;

export type HistoryPreviewTimes = {
  /** A running job that nobody asks about for this long is stopped. */
  idleMs: number;
  /** How long a finished job keeps its references. */
  keepMs: number;
};
const TIMES: HistoryPreviewTimes = { idleMs: 60_000, keepMs: 10 * 60_000 };

class HistoryPreview implements JobAttachment {
  state: HistorySyncState | null = null;
  items: HistoryReference[] = [];
  dropped = false;
  askedAt = Date.now();
  private readonly conversations = new Map<string, HistoryConversation>();

  addConversations(changed: HistoryConversation[]): void {
    for (const conversation of changed) {
      this.conversations.set(`${conversation.chat}/${conversation.threadId}`, conversation);
    }
  }

  addItems(items: HistoryReference[]): void {
    if (!this.dropped) this.items.push(...items);
  }

  drop(): void {
    this.dropped = true;
    this.items = [];
  }

  view(): unknown {
    return { ...this.state, items: this.items.length, conversations: [...this.conversations.values()] };
  }
}

const previewOf = (job: Job) => (job.history instanceof HistoryPreview ? job.history : undefined);

/** Somebody asked about the job: it is not abandoned. */
export function touchPreview(job: Job): void {
  const preview = previewOf(job);
  if (preview) preview.askedAt = Date.now();
}

export function readPreviewItems(job: Job, query: Record<string, unknown>) {
  const preview = previewOf(job);
  if (!preview) throw new HttpError("not_found", "This job has no items.");
  const { after = "0", ...unknown } = query;
  if (Object.keys(unknown).length > 0) throw new HttpError("bad_request", `Unknown field "${Object.keys(unknown)[0]}".`);
  if (typeof after !== "string" || !/^\d{1,9}$/.test(after)) {
    throw new HttpError("bad_request", 'Field "after" must be a non-negative integer.');
  }
  touchPreview(job);
  if (preview.dropped) throw new HttpError("conflict", "The job did not finish; its references are dropped.");
  const start = Number(after);
  const items = preview.items.slice(start, start + PAGE_SIZE);
  const next = start + items.length;
  return { items, next, done: job.status === "done" && next >= preview.items.length };
}

function readRequest(fields: Record<string, unknown>): HistorySyncRequest {
  const { fromMs, hashKey, threadIds, ...unknown } = fields;
  if (Object.keys(unknown).length > 0) throw new HttpError("bad_request", `Unknown field "${Object.keys(unknown)[0]}".`);
  const wrong = checkHistorySyncRequest({ fromMs, hashKey, threadIds });
  if (wrong) throw new HttpError("bad_request", `${wrong}.`);
  return { fromMs, hashKey, threadIds } as HistorySyncRequest;
}

/** Resolves once the listener has accepted the job. */
export async function startHistoryPreview(
  jobs: JobStore,
  profile: string,
  fields: Record<string, unknown>,
  options: { log: (line: string) => void; times?: Partial<HistoryPreviewTimes> },
): Promise<Job> {
  const request = readRequest(fields);
  const { idleMs, keepMs } = { ...TIMES, ...options.times };

  const info = await getListenerIpcInfo(profile);
  if (!hasListenerCapability(info, "history_sync")) {
    throw new HttpError(
      "unavailable",
      info.available
        ? `The running \`zca listen\` of profile "${profile}" cannot read history. Restart it with this openzca version.`
        : `No \`zca listen\` runs for profile "${profile}".`,
    );
  }
  // No await between this check and the start: two requests at once cannot both pass.
  const running = jobs.running(HISTORY_PREVIEW_KIND, profile);
  if (running) {
    throw new HttpError(
      "conflict",
      `A ${HISTORY_PREVIEW_KIND} job is already running for profile "${profile}" (job ${running.id}).`,
      { "X-Openzca-Job": running.id },
    );
  }

  const preview = new HistoryPreview();
  let onStarted = (): void => undefined;
  const started = new Promise<void>((resolve) => (onStarted = resolve));
  let refusal: unknown;
  const job = jobs.start(
    HISTORY_PREVIEW_KIND,
    profile,
    async (current) => {
      current.history = preview;
      current.ttlMs = keepMs;
      let abandoned = false;
      const idleTimer = setInterval(() => {
        if (abandoned || Date.now() - preview.askedAt < idleMs) return;
        abandoned = true;
        current.controller.abort(new Error("abandoned"));
      }, Math.min(1_000, idleMs / 4));
      let accepted = false;
      try {
        await runHistorySyncViaListenerIpc(
          profile,
          request,
          {
            onStarted: () => {
              accepted = true;
              onStarted();
            },
            onState: (state) => {
              preview.state = state;
              current.updatedAt = new Date();
            },
            onConversations: (conversations) => preview.addConversations(conversations),
            onItems: (items) => preview.addItems(items),
          },
          current.controller.signal,
        );
      } catch (error) {
        if (!accepted) refusal = error;
        throw abandoned ? new HistorySyncError("abandoned") : error;
      } finally {
        clearInterval(idleTimer);
      }
      return { messages: preview.items.length };
    },
    (error) => {
      if (error instanceof HistorySyncError) return { code: error.code, message: error.message };
      // Only its name: the message may hold what the phone sent.
      options.log(`serve: ${HISTORY_PREVIEW_KIND}: internal error (${error instanceof Error ? error.name : "unknown"})`);
      return { code: "internal", message: "Internal server error." };
    },
  );
  await Promise.race([started, job.done]);
  if (refusal && !job.cancelRequested) {
    jobs.remove(job);
    const busy = refusal instanceof HistorySyncError && refusal.code === "busy";
    throw new HttpError(busy ? "conflict" : "unavailable", refusal instanceof Error ? refusal.message : "The listener is gone.");
  }
  return job;
}
