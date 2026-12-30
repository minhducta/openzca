/**
 * Guard 4: what leaves the process. One JSON line per step on stdout, and every field has a type that
 * cannot carry a name, an id or a token: small integers, booleans, words from a fixed list.
 */
import { CHATS, DIRECTIONS, MESSAGE_TYPES } from "./history.ts";
import { KEY_SOURCES } from "./key.ts";
import { SCAN_ERRORS, SCAN_OUTCOMES } from "./login.ts";
import { ANSWERS } from "./measure.ts";
import { AGE_BANDS } from "./photos.ts";
import { OLD_STOPS } from "./server-messages.ts";
import { OPEN_ERRORS, OPEN_OUTCOMES } from "./session.ts";
import { ANSWER_CHOICES, KIND_IDS, PHONES, STOP_REASONS } from "./steps.ts";
import { B_STEPS, FALLBACKS, GONE_CHOICES } from "./steps-b.ts";
import { SYNC_ERRORS } from "./sync.ts";

type Check = (value: unknown) => boolean;

/** Zalo ids and phone numbers are larger than this. */
const MAX_INT = 10_000_000;
const int: Check = (v) => Number.isInteger(v) && Math.abs(v as number) < MAX_INT;
const bool: Check = (v) => typeof v === "boolean";
const oneOf = (words: readonly string[]): Check => (v) => typeof v === "string" && words.includes(v);
const version: Check = (v) => typeof v === "string" && /^\d{1,2}(\.\d{1,2}){1,3}$/.test(v);
const listOf = (check: Check): Check => (v) => Array.isArray(v) && v.length <= 20 && v.every((x) => x === null || check(x));

const LOGOUTS = ["ok", "failed_token", "failed_logout", "failed_setsid"];

const step = oneOf(B_STEPS);
const answer = oneOf(ANSWERS);
const ints = <T extends string>(...names: T[]) => Object.fromEntries(names.map((name) => [name, int])) as Record<T, Check>;
const cell = { direction: oneOf(DIRECTIONS), chat: oneOf(CHATS), type: oneOf(MESSAGE_TYPES) };
const match = {
  source: oneOf(["live", "all"]),
  ...ints("comparable", "matched", "by_msg_id", "by_cli_msg_id", "by_time_and_hash", "content_differs", "not_found"),
};

export const EVENTS = {
  started: { part: oneOf(["A", "B"]), codegen_blocked: bool },
  setup: { phone: oneOf(PHONES), zalo_version: version },
  scan: {
    kind: oneOf(KIND_IDS),
    step,
    attempt: int,
    outcome: oneOf(SCAN_OUTCOMES),
    error: oneOf(SCAN_ERRORS),
    zalo_code: int,
    statuses: listOf(int),
    new_qr_supported: bool,
    second_image_present: bool,
    second_token_present: bool,
    extra_scans: int,
    scan_ms: int,
    confirm_ms: int,
    logout: oneOf(LOGOUTS),
  },
  answers: {
    kind: oneOf(KIND_IDS),
    after: oneOf(SCAN_OUTCOMES),
    box: oneOf(ANSWER_CHOICES.box),
    app: oneOf(ANSWER_CHOICES.app),
    device: oneOf(ANSWER_CHOICES.device),
    warning: oneOf(ANSWER_CHOICES.warning),
    second_scan: oneOf(ANSWER_CHOICES.second_scan),
  },
  skipped: { kind: oneOf(KIND_IDS), step },
  stopped: { reason: oneOf(STOP_REASONS), kind: oneOf(KIND_IDS), step },
  finished: { k4_offered: bool, kinds_answered: int },
  paired: {},
  crash: { code: oneOf(["uncaught", "startup", "job"]) },

  // ---- part B ----
  fallback: { reason: oneOf(FALLBACKS), login_kind: oneOf(KIND_IDS) },
  decoder: { ok: bool, needs_codegen: bool },
  session: { step, outcome: oneOf(OPEN_OUTCOMES), error: oneOf(OPEN_ERRORS), logout: oneOf(LOGOUTS) },
  key: { step, source: oneOf(KEY_SOURCES), ...ints("pc", "age_ms", "waited_ms", "unusable_offers", "pages") },
  sync: {
    step,
    stage: oneOf(["list", "messages"]),
    with_key: bool,
    ok: bool,
    error: oneOf(SYNC_ERRORS),
    statuses: listOf(int),
    ...ints("attempt", "prompts", "requests", "retried", "ms"),
  },
  sync_load: { step, ...ints("attempt", "longest_stall_ms", "drops", "rss_mib") },
  history: { step, ...ints("days", "conversations", "threads_unresolved", "messages", "ids_unresolved", "id_requests_failed") },
  history_cell: {
    step,
    ...cell,
    ...ints("messages", "msg_id_zero", "cli_msg_id_missing", "cli_msg_id_repeated", "sender_null"),
  },
  history_error: { step, ...ints("code", "count") },
  match: { ...match, ...ints("references", "out_of_range", "recalled", "failed_piece", "thread_missing") },
  match_cell: { ...cell, ...match },
  old_messages: {
    ...ints("messages", "pages", "oldest_hours"),
    stop_direct: oneOf(OLD_STOPS),
    stop_group: oneOf(OLD_STOPS),
  },
  live: ints("received", "expected", "missed", "drops"),
  photos: { band: oneOf(AGE_BANDS), ...ints("known", "tried", "ok", "gone", "refused", "other", "failed") },
  checks: ints("shown", "match", "mismatch"),
  listener: { codes: listOf(int), ended: bool, ...ints("drops", "errors", "minutes") },
  logout: { result: oneOf(LOGOUTS) },
  verdict: {
    history: answer,
    ids: answer,
    threads: answer,
    listener: answer,
    overall: answer,
    v2_no_answer: bool,
    with_box: bool,
    without_box: bool,
    device_gone: oneOf(GONE_CHOICES),
    ...ints("comparable", "matched", "messages"),
  },
} satisfies Record<string, Record<string, Check>>;

export type EventName = keyof typeof EVENTS;
export type Recorder = (event: EventName, fields?: Record<string, unknown>) => void;

export function createRecorder(
  write: (line: string) => void = (line) => void process.stdout.write(line),
  now: () => Date = () => new Date(),
): Recorder {
  return (event, fields = {}) => {
    const schema: Record<string, Check> = EVENTS[event];
    const line: Record<string, unknown> = { ts: now().toISOString(), event };
    let refused = 0;
    for (const [name, value] of Object.entries(fields)) {
      const check = Object.hasOwn(schema, name) ? schema[name] : undefined;
      if (!check || (value !== null && value !== undefined && !check(value))) {
        refused++;
        if (check) line[name] = null;
      } else line[name] = value ?? null;
    }
    if (refused > 0) line.refused_fields = refused;
    write(`${JSON.stringify(line)}\n`);
  };
}
