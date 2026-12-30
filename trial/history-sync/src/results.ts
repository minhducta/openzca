/**
 * Guard 4: what leaves the process. One JSON line per step on stdout, and every field has a type that
 * cannot carry a name, an id or a token: small integers, booleans, words from a fixed list.
 */
import { SCAN_ERRORS, SCAN_OUTCOMES } from "./login.ts";
import { ANSWER_CHOICES, KIND_IDS, PHONES, STOP_REASONS } from "./steps.ts";

type Check = (value: unknown) => boolean;

/** Zalo ids and phone numbers are larger than this. */
const MAX_INT = 10_000_000;
const int: Check = (v) => Number.isInteger(v) && Math.abs(v as number) < MAX_INT;
const bool: Check = (v) => typeof v === "boolean";
const oneOf = (words: readonly string[]): Check => (v) => typeof v === "string" && words.includes(v);
const version: Check = (v) => typeof v === "string" && /^\d{1,2}(\.\d{1,2}){1,3}$/.test(v);
const listOf = (check: Check): Check => (v) => Array.isArray(v) && v.length <= 20 && v.every((x) => x === null || check(x));

const LOGOUTS = ["ok", "failed_token", "failed_logout", "failed_setsid"];

export const EVENTS = {
  started: { codegen_blocked: bool },
  setup: { phone: oneOf(PHONES), zalo_version: version },
  scan: {
    kind: oneOf(KIND_IDS),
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
  skipped: { kind: oneOf(KIND_IDS) },
  stopped: { reason: oneOf(STOP_REASONS), kind: oneOf(KIND_IDS) },
  finished: { k4_offered: bool, kinds_answered: int },
  paired: {},
  crash: { code: oneOf(["uncaught", "startup"]) },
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
