/**
 * What the page walks through. Part A only; part B adds its steps to `STEPS` and its own runner.
 */
import type { ScanOutcome } from "./login.ts";

export const PHONES = ["android", "iphone"] as const;
export type Phone = (typeof PHONES)[number];

/** K0 is Zalo's own page in the user's browser: a scan step without code of ours. */
export const KIND_IDS = ["K0", "K1", "K3", "K2", "K4"] as const;
export type KindId = (typeof KIND_IDS)[number];

const YES_NO = ["yes", "no", "unsure"] as const;
/** Choices, never free text: what the user types would end up in the result. */
export const ANSWER_CHOICES = {
  box: YES_NO,
  app: ["zalo_web", "zalo_me", "other", "unsure"],
  device: ["firefox_windows", "chrome_windows", "other", "unsure"],
  warning: YES_NO,
  second_scan: YES_NO,
} as const;
export type QuestionId = keyof typeof ANSWER_CHOICES;
export type Answers = { [Q in QuestionId]: (typeof ANSWER_CHOICES)[Q][number] };

export const STOP_REASONS = [
  "user",
  "idle",
  "shutdown",
  "account_restricted",
  "account_verify",
  "phone_logged_out",
] as const;
export type StopReason = (typeof STOP_REASONS)[number];
/** Guard 6: after these the trial does not go on without the team. */
export const FINAL_REASONS: readonly StopReason[] = ["account_restricted", "account_verify", "phone_logged_out"];

export type StepId = "setup" | KindId | "finish";

export type KindResult = {
  attempts: number;
  outcome: ScanOutcome | null;
  answers: Answers | null;
  skipped: boolean;
};

const boxOf = (results: Record<KindId, KindResult>, kind: KindId) => results[kind].answers?.box;

/** K4 only makes sense when the real page shows the box and neither K2 nor K3 does. */
export const k4Offered = (results: Record<KindId, KindResult>) =>
  boxOf(results, "K0") === "yes" && boxOf(results, "K2") === "no" && boxOf(results, "K3") === "no";

export const STEPS: { id: StepId; offered: (results: Record<KindId, KindResult>) => boolean }[] = [
  { id: "setup", offered: () => true },
  { id: "K0", offered: () => true },
  { id: "K1", offered: () => true },
  { id: "K3", offered: () => true },
  { id: "K2", offered: () => true },
  { id: "K4", offered: k4Offered },
  { id: "finish", offered: () => true },
];

/** The confirm screen was seen, so there is something to answer. */
const SEEN: readonly (ScanOutcome | null)[] = ["declined", "confirm_timeout", "confirmed_by_mistake"];
export const canAnswer = (kind: KindId, outcome: ScanOutcome | null) => kind === "K0" || SEEN.includes(outcome);

/** `not_testable` is a result of its own: no question about the box is asked. */
export const isDone = (result: KindResult) =>
  result.answers !== null || result.skipped || result.outcome === "not_testable";
