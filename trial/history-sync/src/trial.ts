/**
 * The state of the trial. It lives in memory only; the page shows `view()` and sends actions.
 */
import { QR_KINDS } from "./kinds.ts";
import type { ScanEvent, ScanOptions, ScanRecord } from "./login.ts";
import { checkName, isHubName, normalizeName, type NameVerdict } from "./names.ts";
import type { Recorder } from "./results.ts";
import {
  ANSWER_CHOICES,
  FINAL_REASONS,
  KIND_IDS,
  PHONES,
  STEPS,
  canAnswer,
  isDone,
  k4Offered,
  type Answers,
  type KindId,
  type KindResult,
  type Phone,
  type StepId,
  type StopReason,
} from "./steps.ts";

/** Each scan is one more login attempt on the account. */
export const MAX_SCANS_PER_KIND = 6;
export const IDLE_MS = 30 * 60_000;

export const ACTION_ERRORS = [
  "bad_request",
  "bad_name",
  "hub_account",
  "bad_version",
  "not_now",
  "still_closing",
  "too_many_scans",
  "answers_missing",
] as const;
export type ActionError = (typeof ACTION_ERRORS)[number];

export class ActionRefused extends Error {
  code: ActionError;
  constructor(code: ActionError) {
    super(code);
    this.code = code;
  }
}

type Run = {
  kind: KindId;
  phase: "preparing" | "qr" | "scanned";
  image: string | null;
  layer: number;
  expiresAt: number | null;
  name: string | null;
  avatar: string | null;
  verdict: NameVerdict | null;
  abort: AbortController;
  /** Stopped by the user, still waiting for a late answer of the phone. */
  closing: boolean;
  finished: Promise<void>;
};

export type TrialDeps = {
  scan: (options: Pick<ScanOptions, "kind" | "checkName" | "onEvent" | "signal">) => Promise<ScanRecord>;
  record: Recorder;
  hubNames: readonly string[];
  idleMs?: number;
};

const emptyResult = (): KindResult => ({ attempts: 0, outcome: null, answers: null, skipped: false });

const includes = <T extends string>(list: readonly T[], value: unknown): value is T =>
  (list as readonly unknown[]).includes(value);

export function createTrial(deps: TrialDeps) {
  const idleMs = deps.idleMs ?? IDLE_MS;
  const results = Object.fromEntries(KIND_IDS.map((id) => [id, emptyResult()])) as Record<KindId, KindResult>;
  let step: StepId = "setup";
  let phone: Phone | null = null;
  let zaloVersion: string | null = null;
  let accountName: string | null = null;
  let run: Run | null = null;
  let last: { kind: KindId; record: ScanRecord; name: string | null } | null = null;
  let stopped: StopReason | null = null;
  let finished = false;
  let idleTimer: NodeJS.Timeout | undefined;

  const offeredSteps = () => STEPS.filter((s) => s.offered(results)).map((s) => s.id);
  const isKind = (id: StepId): id is KindId => includes(KIND_IDS, id);
  const nextOpenStep = (): StepId =>
    offeredSteps().find((id) => (id === "setup" ? accountName === null : isKind(id) ? !isDone(results[id]) : true)) ??
    "finish";

  function touch() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => stop("idle"), idleMs);
    idleTimer.unref();
  }

  /** Ends the running scan. The names go; counts, answers and the step stay. */
  function stop(reason: StopReason) {
    if (reason === "idle" && (stopped || (accountName === null && !run))) return;
    clearTimeout(idleTimer);
    deps.record("stopped", { reason, kind: run?.kind ?? null });
    if (run) {
      run.closing = true;
      run.image = null;
      run.abort.abort();
    }
    // A name seen on a finished scan is not needed any more either.
    if (last) last.name = null;
    accountName = null;
    stopped = reason;
  }

  function start(kind: KindId) {
    if (kind === "K0") throw new ActionRefused("not_now");
    if (run) throw new ActionRefused(run.closing ? "still_closing" : "not_now");
    if (accountName === null) throw new ActionRefused("not_now");
    const result = results[kind];
    if (result.attempts >= MAX_SCANS_PER_KIND) throw new ActionRefused("too_many_scans");
    result.attempts++;
    result.outcome = null;
    result.answers = null;
    result.skipped = false;
    last = null;

    const typed = accountName;
    const mine: Run = {
      kind,
      phase: "preparing",
      image: null,
      layer: 1,
      expiresAt: null,
      name: null,
      avatar: null,
      verdict: null,
      abort: new AbortController(),
      closing: false,
      finished: Promise.resolve(),
    };
    run = mine;

    const onEvent = (event: ScanEvent) => {
      if (!mine.closing) touch();
      if (event.type === "qr") {
        mine.phase = "qr";
        mine.image = mine.closing ? null : event.image;
        mine.layer = event.layer;
        mine.expiresAt = event.expiresAt;
      } else {
        mine.phase = "scanned";
        mine.image = null;
        mine.expiresAt = null;
        mine.name = event.name;
        mine.avatar = event.avatar;
        mine.verdict = event.verdict;
      }
    };

    mine.finished = deps
      .scan({
        kind: QR_KINDS[kind],
        checkName: (returned) => checkName(typed, returned, deps.hubNames),
        onEvent,
        signal: mine.abort.signal,
      })
      .then((record) => {
        result.outcome = record.outcome;
        last = { kind, record, name: mine.closing ? null : mine.name };
        run = null;
        deps.record("scan", {
          kind,
          attempt: result.attempts,
          outcome: record.outcome,
          error: record.error,
          zalo_code: record.zaloCode,
          statuses: record.statuses,
          new_qr_supported: record.newQrSupported,
          second_image_present: record.secondImagePresent,
          second_token_present: record.secondTokenPresent,
          extra_scans: record.extraScans,
          scan_ms: record.scanMs,
          confirm_ms: record.confirmMs,
          logout: record.logout,
        });
        if (!mine.closing) touch();
      });
  }

  function setup(input: Record<string, unknown>) {
    if (run) throw new ActionRefused(run.closing ? "still_closing" : "not_now");
    if (!includes(PHONES, input.phone)) throw new ActionRefused("bad_request");
    const version = typeof input.version === "string" ? input.version.trim() : "";
    if (version !== "" && !/^\d{1,2}(\.\d{1,2}){1,3}$/.test(version)) throw new ActionRefused("bad_version");
    const name = typeof input.name === "string" ? normalizeName(input.name) : "";
    if (!name || name.length > 100) throw new ActionRefused("bad_name");
    if (isHubName(name, deps.hubNames)) throw new ActionRefused("hub_account");
    phone = input.phone;
    zaloVersion = version || null;
    accountName = name;
    deps.record("setup", { phone, zalo_version: zaloVersion });
    step = nextOpenStep();
  }

  function answer(kind: KindId, input: unknown) {
    if (run || !canAnswer(kind, results[kind].outcome)) throw new ActionRefused("not_now");
    const given = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
    const answers: Record<string, string> = {};
    for (const [question, choices] of Object.entries(ANSWER_CHOICES)) {
      const value = given[question];
      if (!includes(choices as readonly string[], value)) throw new ActionRefused("answers_missing");
      answers[question] = value;
    }
    results[kind].answers = answers as Answers;
    results[kind].skipped = false;
    if (kind === "K0") results[kind].attempts++;
    deps.record("answers", { kind, after: results[kind].outcome, ...answers });
    step = nextOpenStep();
  }

  function goTo(target: unknown) {
    const id = offeredSteps().find((offered) => offered === target);
    if (run || !id) throw new ActionRefused("not_now");
    if (id !== "setup" && accountName === null) throw new ActionRefused("not_now");
    step = id;
    last = null;
  }

  function act(input: Record<string, unknown>) {
    const type = input.type;
    if (type === "report") {
      const reason = FINAL_REASONS.find((final) => final === input.reason);
      if (!reason) throw new ActionRefused("bad_request");
      if (stopped && FINAL_REASONS.includes(stopped)) return;
      stop(reason);
      return;
    }
    if (type === "stop") {
      if (!stopped) stop("user");
      return;
    }
    if (type === "resume") {
      if (!stopped || FINAL_REASONS.includes(stopped)) throw new ActionRefused("not_now");
      if (run) throw new ActionRefused("still_closing");
      stopped = null;
      step = "setup";
      touch();
      return;
    }
    if (stopped || finished) throw new ActionRefused("not_now");
    touch();
    const kind = isKind(step) ? step : null;
    switch (type) {
      case "setup":
        if (step !== "setup") throw new ActionRefused("not_now");
        return setup(input);
      case "start":
        if (!kind) throw new ActionRefused("not_now");
        return start(kind);
      case "answer":
        if (!kind) throw new ActionRefused("not_now");
        return answer(kind, input.answers);
      case "skip":
        if (!kind || run) throw new ActionRefused("not_now");
        results[kind].skipped = true;
        deps.record("skipped", { kind });
        step = nextOpenStep();
        return;
      case "next":
        // Leaves a kind that already has its result, "not testable" included.
        if (!kind || run || !isDone(results[kind])) throw new ActionRefused("not_now");
        step = nextOpenStep();
        return;
      case "goto":
        return goTo(input.step);
      case "finish":
        if (step !== "finish" || run) throw new ActionRefused("not_now");
        finished = true;
        accountName = null;
        last = null;
        clearTimeout(idleTimer);
        deps.record("finished", {
          k4_offered: k4Offered(results),
          kinds_answered: KIND_IDS.filter((id) => results[id].answers).length,
        });
        return;
      default:
        throw new ActionRefused("bad_request");
    }
  }

  function view() {
    const kind = isKind(step) ? step : null;
    const ended = last && last.kind === kind ? last : null;
    return {
      step,
      stopped,
      finalStop: stopped !== null && FINAL_REASONS.includes(stopped),
      finished,
      phone,
      zaloVersion,
      accountName,
      steps: offeredSteps().map((id) => ({
        id,
        done: id === "setup" ? accountName !== null : isKind(id) ? isDone(results[id]) : finished,
      })),
      run: run && {
        kind: run.kind,
        phase: run.phase,
        image: run.image,
        layer: run.layer,
        secondsLeft: run.expiresAt === null ? null : Math.max(0, Math.round((run.expiresAt - Date.now()) / 1000)),
        name: run.closing ? null : run.name,
        avatar: run.closing ? null : run.avatar,
        closing: run.closing,
      },
      ended: ended && {
        outcome: ended.record.outcome,
        error: ended.record.error,
        logout: ended.record.logout,
        name: ended.name,
      },
      /** The last scan ended after "Dừng": the page still has to say what became of the session. */
      lateLogout: stopped && last?.record.outcome === "confirmed_by_mistake" ? last.record.logout : null,
      canAnswer: kind !== null && !run && canAnswer(kind, results[kind].outcome),
      attemptsLeft: kind && kind !== "K0" ? MAX_SCANS_PER_KIND - results[kind].attempts : null,
    };
  }

  return {
    act,
    view,
    /** For SIGTERM: stop, then wait for the phone's last word, at most `ms`. */
    async shutdown(ms: number) {
      if (!stopped) stop("shutdown");
      if (!run) return;
      const limit = new Promise<void>((resolve) => setTimeout(resolve, ms).unref());
      await Promise.race([run.finished, limit]);
    },
  };
}

export type Trial = ReturnType<typeof createTrial>;
export type TrialView = ReturnType<Trial["view"]>;
