/** Part B: what the page walks through, and in which order when something did not work. */
import type { QrKindId } from "./kinds.ts";

export const B_STEPS = ["B1", "B2", "B3", "B4", "B5"] as const;
export type StepB = (typeof B_STEPS)[number];

/**
 * Why B1 (sync with the box) cannot give the history, so that B4 (without the box) has to:
 * part A found no kind to log in with that shows the box; the kind that did cannot log in; B1 was tried and failed.
 */
export const FALLBACKS = ["no_box", "cannot_log_in", "b1_failed"] as const;
export type Fallback = (typeof FALLBACKS)[number];

/** What part A found: the first kind that showed the box, or "none": log in with FALLBACK_KIND, without a box. */
export const LOGIN_KINDS = ["K1", "K2", "K3", "K4", "none"] as const;
export type LoginKind = (typeof LOGIN_KINDS)[number];
/** The login of openzca today, for when no newer one shows the box or it stops at the trusted-device flow. */
export const FALLBACK_KIND: QrKindId = "K1";

export const planOf = (fallback: Fallback | null): readonly StepB[] =>
  fallback === null ? B_STEPS : ["B4", "B2", "B3", "B5"];
/** The step whose history B2 and B3 look at. */
export const mainStepOf = (fallback: Fallback | null): "B1" | "B4" => (fallback === null ? "B1" : "B4");

export const GONE_CHOICES = ["yes", "no", "unsure"] as const;
export const CHECK_CHOICES = ["match", "mismatch"] as const;
