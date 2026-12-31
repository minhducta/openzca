/**
 * The state of part B: log in with a scan, fetch the history from the phone, compare it, log out.
 * Messages, names and the session live in `memory` and `session`, which a stop empties; what is kept over a
 * stop is `kept`: counts, answers and the step.
 */
import { monitorEventLoopDelay } from "node:perf_hooks";
import { pickConversations, startOfDay, type Shown } from "./conversations.ts";
import { createHasher, mergeHistory, readReference, recalledId, type History, type Reference } from "./history.ts";
import { waitForKey } from "./key.ts";
import { QR_KINDS, type QrKindId } from "./kinds.ts";
import type { ScanEvent, ScanOptions, ScanRecord } from "./login.ts";
import type { LogoutResult } from "./logout.ts";
import { compare, describeHistory, judge, missedLive, type Comparison, type Evidence, type Verdict } from "./measure.ts";
import { checkName, type NameVerdict } from "./names.ts";
import { checkPhotos } from "./photos.ts";
import type { Recorder } from "./results.ts";
import { fetchOldMessages } from "./server-messages.ts";
import type { OpenResult, Session } from "./session.ts";
import { ActionRefused, includes, readSetup } from "./setup.ts";
import { FINAL_REASONS, type Phone, type StopReason } from "./steps.ts";
import {
  B_STEPS,
  CHECK_CHOICES,
  FALLBACK_KIND,
  GONE_CHOICES,
  mainStepOf,
  planOf,
  type Fallback,
  type LoginKind,
  type StepB,
} from "./steps-b.ts";
import { SILENT_ERRORS, syncHistory, type StageReport, type SyncError, type SyncProgress, type SyncTimeouts } from "./sync.ts";
import type { ZProto } from "./zca.ts";

const DAY_MS = 24 * 3_600_000;
export const HISTORY_DAYS = 30;
/** Each scan is one more login on the account, each sync one more request to the phone. */
export const MAX_SCANS_PER_STEP = 6;
export const MAX_SYNCS_PER_STEP = 6;
const SILENT_ATTEMPTS = 2;
const FAILED_LOGINS = 2;

export type Timings = { idleMs: number; keyMs: number; waitMs: number; oldPageMs?: number; sync?: SyncTimeouts };
export const TIMINGS: Timings = { idleMs: 30 * 60_000, keyMs: 30_000, waitMs: 3 * 60_000 };

export type ConfirmedScan = { record: ScanRecord; open: (signal: AbortSignal) => Promise<OpenResult> };
export type TrialBDeps = {
  scan: (options: Pick<ScanOptions, "kind" | "checkName" | "onEvent" | "signal">) => Promise<ConfirmedScan>;
  loadDecoder: () => Promise<ZProto>;
  /** For the pieces of the history and the photo links. */
  fetch: typeof fetch;
  record: Recorder;
  hubNames: readonly string[];
  loginKind: LoginKind;
  timings?: Timings;
};

type JobPhase = "decoder" | "preparing" | "qr" | "scanned" | "opening" | "key" | SyncProgress["phase"] | "comparing" | "logout";
type Job = {
  phase: JobPhase;
  abort: AbortController;
  image: string | null;
  layer: number;
  expiresAt: number | null;
  name: string | null;
  avatar: string | null;
  verdict: NameVerdict | null;
  /** The phone is asking its user right now. */
  phoneAsks: boolean;
  done: number;
  total: number;
  messages: number;
};
type Problem =
  | { type: "scan"; outcome: ScanRecord["outcome"] | "login_failed" | "hub_account_logged_in"; logout: LogoutResult | null; name: string | null }
  | { type: "sync"; error: SyncError }
  | { type: "decoder"; codegen: boolean };

type Memory = {
  history: History | null;
  live: Reference[];
  recalled: Set<string>;
  shown: Shown[] | null;
};

export function createTrialB(deps: TrialBDeps) {
  const { record } = deps;
  const timings = deps.timings ?? TIMINGS;
  const hash = createHasher();

  // ---- kept over a stop: counts and choices, nothing personal ----
  const kept = {
    step: (deps.loginKind === "none" ? "B4" : "B1") as StepB,
    fallback: (deps.loginKind === "none" ? "no_box" : null) as Fallback | null,
    kind: (deps.loginKind === "none" ? FALLBACK_KIND : deps.loginKind) as QrKindId,
    done: new Set<StepB>(),
    scans: Object.fromEntries(B_STEPS.map((s) => [s, 0])) as Record<StepB, number>,
    syncs: Object.fromEntries(B_STEPS.map((s) => [s, 0])) as Record<StepB, number>,
    failedLogins: 0,
    silentSyncs: 0,
    /** Counts of the last good sync of each step, for the page. */
    fetched: {} as Partial<Record<StepB, { conversations: number; messages: number }>>,
    evidence: {
      messages: 0,
      conversations: 0,
      threadsUnresolved: 0,
      checks: [] as Evidence["checks"],
      comparison: null as Comparison | null,
      listener: null as Evidence["listener"],
      /** Zalo closed the connection for good at some time. A later login does not undo that. */
      listenerEnded: false,
    },
  };
  let phone: Phone | null = null;
  let zaloVersion: string | null = null;

  // ---- dropped by a stop ----
  let accountName: string | null = null;
  let session: Session | null = null;
  /** Ends the calls of the session, but not its logout. */
  let sessionAbort: AbortController | null = null;
  let memory: Memory | null = null;
  let problem: Problem | null = null;
  /** Logged in without the phone's key: did the user forget the box? */
  let keyMissing = false;

  let job: Job | null = null;
  let active: Promise<void> = Promise.resolve();
  let closing = false;
  let stopped: StopReason | null = null;
  let lastLogout: LogoutResult | null = null;
  let loggedOut = false;
  let verdict: Verdict | null = null;
  let idleTimer: NodeJS.Timeout | undefined;

  const v2Silent = () => kept.silentSyncs >= SILENT_ATTEMPTS && Object.keys(kept.fetched).length === 0;
  const loginStuck = () => kept.kind === FALLBACK_KIND && kept.failedLogins >= FAILED_LOGINS;
  const mainStep = () => mainStepOf(kept.fallback);
  const plan = () => planOf(kept.fallback);

  function touch() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      // Work in progress has its own time limits and counts as activity.
      if (job) touch();
      else stop("idle");
    }, timings.idleMs);
    idleTimer.unref();
  }

  function useFallback(reason: Fallback) {
    if (kept.fallback) return;
    kept.fallback = reason;
    record("fallback", { reason, login_kind: kept.kind });
    if (kept.step === "B1") kept.step = "B4";
  }

  /** Runs `work` as the one job. Its errors end up in `problem`, never in a log. */
  function startJob(phase: JobPhase, work: (mine: Job) => Promise<void>) {
    if (closing) throw new ActionRefused("still_closing");
    if (job) throw new ActionRefused("not_now");
    problem = null;
    const mine: Job = {
      phase,
      abort: new AbortController(),
      image: null,
      layer: 1,
      expiresAt: null,
      name: null,
      avatar: null,
      verdict: null,
      phoneAsks: false,
      done: 0,
      total: 0,
      messages: 0,
    };
    job = mine;
    active = work(mine)
      .catch(() => {
        record("crash", { code: "job" });
        problem ??= { type: "sync", error: "decode" };
      })
      .finally(() => {
        job = null;
        if (!stopped) touch();
      });
  }

  async function closeSession(): Promise<void> {
    if (!session) return;
    const ending = session;
    session = null;
    const { drops, codes, errors, ended, connectedAt } = ending.stats;
    kept.evidence.listenerEnded ||= ended;
    record("listener", {
      drops,
      codes,
      errors,
      ended,
      minutes: connectedAt === null ? null : Math.round((Date.now() - connectedAt) / 60_000),
    });
    lastLogout = await ending.close();
    record("logout", { result: lastLogout });
    memory = null;
    keyMissing = false;
  }

  /** Ends everything at once; the account's name, session and messages go. */
  function stop(reason: StopReason) {
    if (reason === "idle" && (stopped || verdict)) return;
    clearTimeout(idleTimer);
    record("stopped", { reason, step: kept.step });
    stopped = reason;
    accountName = null;
    problem = null;
    lastLogout = null;
    if (memory) memory.shown = null;
    if (job) {
      job.image = job.name = job.avatar = null;
      job.abort.abort();
    }
    sessionAbort?.abort();
    closing = true;
    active = active.then(closeSession).finally(() => {
      memory = null;
      problem = null;
      closing = false;
    });
  }

  // ---- log in ----

  function start() {
    const { step } = kept;
    if (step === "B5" || accountName === null) throw new ActionRefused("not_now");
    if ((step === "B2" || step === "B3") && session && !session.stats.ended) throw new ActionRefused("not_now");
    if (kept.scans[step] >= MAX_SCANS_PER_STEP) throw new ActionRefused("too_many_scans");
    const typed = accountName;
    startJob(session ? "logout" : "decoder", async (mine) => {
      const { signal } = mine.abort;
      await closeSession();
      if (signal.aborted) return;

      // Before the login: the key of the phone lives two minutes only.
      mine.phase = "decoder";
      let zproto: ZProto;
      try {
        zproto = await deps.loadDecoder();
      } catch (error) {
        const codegen = error instanceof EvalError;
        record("decoder", { ok: false, needs_codegen: codegen });
        problem = { type: "decoder", codegen };
        return;
      }
      if (signal.aborted) return;

      mine.phase = "preparing";
      const attempt = ++kept.scans[step];
      const kind = kept.kind;
      const { record: scan, open } = await deps.scan({
        kind: QR_KINDS[kind],
        checkName: (returned) => checkName(typed, returned, deps.hubNames),
        onEvent: (event) => onScanEvent(mine, event),
        signal,
      });
      record("scan", {
        kind,
        step,
        attempt,
        outcome: scan.outcome,
        error: scan.error,
        zalo_code: scan.zaloCode,
        statuses: scan.statuses,
        new_qr_supported: scan.newQrSupported,
        second_image_present: scan.secondImagePresent,
        second_token_present: scan.secondTokenPresent,
        extra_scans: scan.extraScans,
        scan_ms: scan.scanMs,
        confirm_ms: scan.confirmMs,
        logout: scan.logout,
      });
      if (scan.outcome !== "confirmed") {
        lastLogout = scan.logout ?? lastLogout;
        problem = { type: "scan", outcome: scan.outcome, logout: scan.logout, name: signal.aborted ? null : mine.name };
        if (scan.outcome === "not_testable") cannotLogIn(true);
        else if (scan.outcome === "failed") cannotLogIn(false);
        return;
      }

      mine.phase = "opening";
      mine.image = mine.avatar = null;
      sessionAbort = mine.abort;
      const opened = await open(signal);
      record("session", {
        step,
        outcome: opened.outcome,
        error: opened.outcome === "ok" ? null : opened.error,
        logout: opened.outcome === "ok" ? null : opened.logout,
      });
      if (opened.outcome !== "ok") {
        lastLogout = opened.logout;
        const outcome = opened.outcome === "hub_account" ? "hub_account_logged_in" : "login_failed";
        problem = { type: "scan", outcome, logout: opened.logout, name: null };
        if (opened.outcome === "failed") cannotLogIn(false);
        return;
      }
      if (kind === FALLBACK_KIND) kept.failedLogins = 0;
      session = opened.session;
      memory = { history: null, live: [], recalled: new Set(), shown: null };
      listenLive(session, memory);
      if (signal.aborted) return;

      mine.phase = "key";
      const { key, record: found } = await waitForKey(session, timings.keyMs, signal);
      if (signal.aborted) return;
      record("key", { step, ...found });
      if (!key && step === "B1") {
        keyMissing = true;
        return;
      }
      // B4 is the sync without the key, even when the box was ticked by habit.
      await sync(mine, zproto, step, step === "B4" ? null : key);
    });
  }

  function onScanEvent(mine: Job, event: ScanEvent) {
    touch();
    const quiet = mine.abort.signal.aborted;
    if (event.type === "qr") {
      mine.phase = "qr";
      mine.image = quiet ? null : event.image;
      mine.layer = event.layer;
      mine.expiresAt = event.expiresAt;
    } else if (event.type === "scanned") {
      mine.phase = "scanned";
      mine.image = null;
      mine.expiresAt = null;
      mine.name = quiet ? null : event.name;
      mine.avatar = quiet ? null : event.avatar;
      mine.verdict = event.verdict;
    }
  }

  /** The newer login stops for this account: go on with the one of openzca, and without the box. */
  function cannotLogIn(forSure: boolean) {
    kept.failedLogins = forSure ? FAILED_LOGINS : kept.failedLogins + 1;
    // Nothing is left to change to: the page says so (`loginStuck`), the user tries again or moves on.
    if (kept.kind === FALLBACK_KIND || kept.failedLogins < FAILED_LOGINS) return;
    kept.kind = FALLBACK_KIND;
    kept.failedLogins = 0;
    if (kept.fallback) record("fallback", { reason: "cannot_log_in", login_kind: kept.kind });
    else useFallback("cannot_log_in");
  }

  function listenLive(from: Session, into: Memory) {
    from.onMessage((message, chat) => {
      const recalled = recalledId(message);
      if (recalled) into.recalled.add(recalled);
      const reference = readReference(message, chat, hash);
      if (reference) into.live.push(reference);
      // The user is at work; what others send says nothing about that.
      if (message.isSelf && !stopped) touch();
    });
  }

  // ---- fetch the history ----

  const stageFields = (stage: StageReport) => ({
    ok: stage.error === null,
    error: stage.error,
    statuses: stage.statuses.slice(0, 20),
    prompts: stage.prompts,
    requests: stage.requests,
    retried: stage.retried,
    ms: stage.ms,
  });

  async function sync(mine: Job, zproto: ZProto, step: StepB, key: string | null): Promise<boolean> {
    if (!session || !memory) return false;
    const [from, into] = [session, memory];
    const recent = step === "B2" && into.history !== null;
    const attempt = ++kept.syncs[step];
    const dropsBefore = from.stats.drops;
    const stall = monitorEventLoopDelay({ resolution: 20 });
    stall.enable();
    const { report, history } = await syncHistory({
      source: { uid: from.uid, ctx: from.ctx, listener: from.listener, zproto, fetch: deps.fetch, resolveIds: from.resolveIds },
      // The second time only what is new since the list, with a day of overlap.
      from: recent ? into.history!.listedAt - DAY_MS : startOfDay(Date.now(), HISTORY_DAYS),
      tempKey: key,
      waitMs: step === mainStep() || step === "B4" ? timings.waitMs : 0,
      hash,
      signal: mine.abort.signal,
      timeouts: timings.sync,
      onProgress: (progress) => {
        touch();
        if (progress.phase === "prompt") {
          mine.phoneAsks = progress.open;
          return;
        }
        mine.phase = progress.phase;
        if (progress.phase === "waiting") {
          mine.expiresAt = progress.until;
          mine.total = progress.conversations;
        }
        if (progress.phase === "fetching") ({ done: mine.done, total: mine.total, messages: mine.messages } = progress);
      },
    });
    stall.disable();

    const shared = { step, attempt, with_key: report.withKey };
    record("sync", { ...shared, stage: "list", ...stageFields(report.list) });
    if (report.messages) record("sync", { ...shared, stage: "messages", ...stageFields(report.messages) });
    record("sync_load", {
      step,
      attempt,
      longest_stall_ms: Math.round(stall.max / 1e6),
      drops: from.stats.drops - dropsBefore,
      rss_mib: Math.round(process.memoryUsage().rss / 2 ** 20),
    });
    if (!history) {
      const error = report.messages?.error ?? report.list.error ?? "stopped";
      // A list without messages is an answer: only a phone that sent nothing at all counts as silent.
      if (report.list.error && SILENT_ERRORS.includes(report.list.error)) kept.silentSyncs++;
      if (error !== "stopped") problem = { type: "sync", error };
      return false;
    }

    into.history = recent ? mergeHistory(into.history!, history) : history;
    const { cells, errors, ...totals } = describeHistory(into.history);
    record("history", { step, days: HISTORY_DAYS, ids_unresolved: report.unresolvedIds, id_requests_failed: report.failedIdRequests, ...totals });
    for (const cell of cells) record("history_cell", { step, ...cell });
    for (const error of errors) record("history_error", { step, ...error });
    kept.fetched[step] = { conversations: totals.conversations, messages: totals.messages };
    // In the normal order B4 only answers "does it work without the key".
    if (step !== "B4" || mainStep() === "B4") {
      kept.evidence.messages = totals.messages;
      kept.evidence.conversations = totals.conversations;
      kept.evidence.threadsUnresolved = totals.threads_unresolved;
    }
    if (step === "B1" || step === "B4") kept.done.add(step);
    return true;
  }

  function resync() {
    const { step } = kept;
    if (!session || session.stats.ended || step === "B3" || step === "B5") throw new ActionRefused("not_now");
    if (step === "B2" && !memory?.history) throw new ActionRefused("not_now");
    if (kept.syncs[step] >= MAX_SYNCS_PER_STEP) throw new ActionRefused("too_many_syncs");
    startJob("listing", async (mine) => {
      keyMissing = false;
      const zproto = await deps.loadDecoder();
      const ok = await sync(mine, zproto, step, null);
      if (ok && step === "B2") {
        saveComparison("live", memory!.live);
        kept.done.add("B2");
      }
    });
  }

  function saveComparison(source: "live" | "all", references: readonly Reference[]) {
    const comparison = compare(memory!.history!, references, memory!.recalled);
    const { cells, ...totals } = comparison;
    record("match", { source, ...totals });
    for (const cell of cells) record("match_cell", { source, ...cell });
    kept.evidence.comparison = comparison;
  }

  // ---- compare with the servers and with the phone's screen ----

  function check() {
    if (kept.step !== "B3" || !session || !memory?.history) throw new ActionRefused("not_now");
    const [from, into, history] = [session, memory, memory.history];
    startJob("comparing", async (mine) => {
      const { signal } = mine.abort;
      into.shown = null;
      const askedAt = Date.now();
      const old = await fetchOldMessages(from, { from: history.from, hash, signal, pageMs: timings.oldPageMs });
      if (signal.aborted) return;
      for (const id of old.recalled) into.recalled.add(id);
      const oldest = Math.min(...old.references.map((ref) => ref.ts));
      record("old_messages", {
        messages: old.references.length,
        pages: old.pages,
        stop_direct: old.stops.direct,
        stop_group: old.stops.group,
        oldest_hours: Number.isFinite(oldest) ? Math.round((askedAt - oldest) / 3_600_000) : null,
      });
      saveComparison("all", [...into.live, ...old.references]);

      const lost = missedLive(into.live, old.references, { from: from.stats.connectedAt ?? askedAt, to: askedAt });
      kept.evidence.listener = { drops: from.stats.drops, ended: from.stats.ended, ...lost };
      record("live", { received: into.live.length, ...lost, drops: from.stats.drops });

      for (const counts of await checkPhotos(history, deps.fetch, signal)) record("photos", counts);
      if (signal.aborted) return;
      const shown = await pickConversations(history, (list) => from.names(list)).catch(() => []);
      if (!signal.aborted) into.shown = shown;
    });
  }

  function saveChecks(input: unknown) {
    const shown = memory?.shown;
    if (kept.step !== "B3" || job || !shown) throw new ActionRefused("not_now");
    const given: unknown[] = Array.isArray(input) ? input : [];
    const answers = given.filter((value) => includes(CHECK_CHOICES, value));
    if (given.length !== shown.length || answers.length !== shown.length) throw new ActionRefused("answers_missing");
    kept.evidence.checks = answers;
    record("checks", {
      shown: shown.length,
      match: answers.filter((a) => a === "match").length,
      mismatch: answers.filter((a) => a === "mismatch").length,
    });
    kept.done.add("B3");
    next();
  }

  // ---- walk ----

  function next() {
    const { step } = kept;
    if (job) throw new ActionRefused("not_now");
    // B1 did not give a history: B4 has to, and B2 and B3 come after it.
    if (kept.step === "B1" && !kept.done.has("B1")) {
      if (problem?.type !== "sync") throw new ActionRefused("not_now");
      if (!v2Silent()) useFallback("b1_failed");
    }
    problem = null;
    keyMissing = false;
    // Without a history there is nothing for B2 and B3 to look at.
    const nothing = v2Silent() || (step === "B4" && mainStep() === "B4" && !kept.fetched.B4);
    kept.step = nothing ? "B5" : (plan().find((s) => !kept.done.has(s) && s !== step) ?? "B5");
  }

  function skip() {
    const { step } = kept;
    if (job || step === "B5") throw new ActionRefused("not_now");
    record("skipped", { step });
    if (step === "B1" && !kept.done.has("B1")) {
      problem = null;
      keyMissing = false;
      return useFallback("b1_failed");
    }
    kept.done.add(step);
    next();
  }

  function goTo(target: unknown) {
    const id = plan().find((s) => s === target);
    if (job || !id || accountName === null || loggedOut) throw new ActionRefused("not_now");
    kept.step = id;
    problem = null;
  }

  function logout() {
    if (kept.step !== "B5") throw new ActionRefused("not_now");
    startJob("logout", async () => {
      await closeSession();
      loggedOut = true;
    });
  }

  function finish(gone: unknown) {
    if (kept.step !== "B5" || !loggedOut || job) throw new ActionRefused("not_now");
    if (!includes(GONE_CHOICES, gone)) throw new ActionRefused("answers_missing");
    const { evidence } = kept;
    const listener = evidence.listenerEnded
      ? { drops: 1, expected: 0, missed: 0, ...evidence.listener, ended: true }
      : evidence.listener;
    verdict = judge({ ...evidence, listener, v2Silent: v2Silent() });
    clearTimeout(idleTimer);
    accountName = null;
    record("verdict", {
      ...verdict,
      v2_no_answer: v2Silent(),
      comparable: evidence.comparison?.comparable ?? 0,
      matched: evidence.comparison?.matched ?? 0,
      messages: evidence.messages,
      with_box: kept.done.has("B1"),
      without_box: kept.done.has("B4") && kept.fetched.B4 !== undefined,
      device_gone: gone,
    });
  }

  function act(input: Record<string, unknown>) {
    const { type } = input;
    if (type === "report") {
      const reason = FINAL_REASONS.find((final) => final === input.reason);
      if (!reason) throw new ActionRefused("bad_request");
      if (stopped && FINAL_REASONS.includes(stopped)) return;
      return stop(reason);
    }
    if (type === "stop") return stopped || verdict ? undefined : stop("user");
    if (type === "resume") {
      if (!stopped || FINAL_REASONS.includes(stopped)) throw new ActionRefused("not_now");
      if (closing) throw new ActionRefused("still_closing");
      stopped = null;
      return touch();
    }
    if (stopped || verdict) throw new ActionRefused("not_now");
    touch();
    if (type === "setup") {
      if (accountName !== null || job) throw new ActionRefused("not_now");
      ({ phone, zaloVersion, accountName } = readSetup(input, deps.hubNames));
      return record("setup", { phone, zalo_version: zaloVersion });
    }
    if (accountName === null) throw new ActionRefused("not_now");
    switch (type) {
      case "start":
        return start();
      case "resync":
        return resync();
      case "check":
        return check();
      case "checks":
        return saveChecks(input.answers);
      case "next":
        if (!kept.done.has(kept.step) && problem?.type !== "sync") throw new ActionRefused("not_now");
        return next();
      case "skip":
        return skip();
      case "goto":
        return goTo(input.step);
      case "logout":
        return logout();
      case "finish":
        return finish(input.gone);
      default:
        throw new ActionRefused("bad_request");
    }
  }

  function view() {
    const { step } = kept;
    const secondsLeft = (at: number | null) => (at === null ? null : Math.max(0, Math.round((at - Date.now()) / 1000)));
    const live = { in: 0, out: 0 };
    for (const { direction } of memory?.live ?? []) if (direction !== "unknown") live[direction]++;
    return {
      part: "B" as const,
      step: accountName === null && !verdict ? ("setup" as const) : step,
      steps: plan().map((id) => ({ id, done: kept.done.has(id) || (id === "B5" && verdict !== null) })),
      stopped,
      finalStop: stopped !== null && FINAL_REASONS.includes(stopped),
      closing,
      finished: verdict !== null,
      phone,
      zaloVersion,
      accountName,
      fallback: kept.fallback,
      kind: kept.kind,
      job: job && {
        phase: job.phase,
        image: job.image,
        layer: job.layer,
        secondsLeft: secondsLeft(job.expiresAt),
        name: job.name,
        avatar: job.avatar,
        phoneAsks: job.phoneAsks,
        done: job.done,
        total: job.total,
        messages: job.messages,
      },
      loggedIn: session !== null && !session.stats.ended && !closing,
      /** Zalo ended the session: only a new login helps. */
      listenerEnded: session?.stats.ended ?? false,
      loggedOut,
      lastLogout,
      keyMissing,
      problem,
      /** The last kind there is cannot log in either. */
      loginStuck: loginStuck(),
      v2Silent: v2Silent(),
      fetched: kept.fetched[step] ?? null,
      hasHistory: Boolean(memory?.history),
      live,
      shown: memory?.shown ?? null,
      scansLeft: MAX_SCANS_PER_STEP - kept.scans[step],
      syncsLeft: MAX_SYNCS_PER_STEP - kept.syncs[step],
    };
  }

  return {
    act,
    view,
    /** For SIGTERM: stop, log out, at most `ms`. */
    async shutdown(ms: number) {
      if (!stopped) stop("shutdown");
      const limit = new Promise<void>((resolve) => setTimeout(resolve, ms).unref());
      await Promise.race([active, limit]);
    },
  };
}

export type TrialB = ReturnType<typeof createTrialB>;
export type TrialBView = ReturnType<TrialB["view"]>;
