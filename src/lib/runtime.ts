// Small process helpers: env parsing, send retry, timeouts and shutdown callbacks.

import { ThreadType } from "zca-js";
import { getSendRetryConfigFromEnv, retryable } from "./send-retry.js";
import { writeDebugLine } from "./debug-log.js";
import type { DebugScope } from "./debug-log.js";
import { OpError } from "./errors.js";

export function asThreadType(groupFlag?: boolean): ThreadType {
  return groupFlag ? ThreadType.Group : ThreadType.User;
}

export function parseBooleanFromEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const normalized = raw.toLowerCase();
  if (normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on") {
    return true;
  }
  if (normalized === "0" || normalized === "false" || normalized === "no" || normalized === "off") {
    return false;
  }
  return fallback;
}

export function normalizeCachedId(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(Math.trunc(value));
  }
  return null;
}

export function collectIdsFromCacheEntries(entries: unknown[], keys: string[]): Set<string> {
  const ids = new Set<string>();
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    for (const key of keys) {
      const normalized = normalizeCachedId(row[key]);
      if (normalized) {
        ids.add(normalized);
      }
    }
  }
  return ids;
}

export function parsePositiveIntFromUnknown(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.trunc(value);
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number.parseInt(value.trim(), 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return null;
}

export function retrySendMethod<TArgs extends unknown[], TResult>(
  operation: (...args: TArgs) => Promise<TResult>,
  command: DebugScope | undefined,
  metaBuilder: (...args: TArgs) => Record<string, unknown>,
): (...args: TArgs) => Promise<TResult> {
  const config = getSendRetryConfigFromEnv();
  return retryable(operation, {
    ...config,
    onRetry: ({ attempt, maxRetries, delayMs, error, args }) => {
      writeDebugLine(
        "send.retry",
        {
          ...metaBuilder(...args),
          attempt,
          maxRetries,
          delayMs,
          message: error instanceof Error ? error.message : String(error),
        },
        command,
      );
    },
  });
}

export function parsePositiveIntFromEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return parsed;
}

export function isListenerAlreadyStarted(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return /already started/i.test(error.message);
}

export function toErrorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export const SHUTDOWN_CALLBACKS = new Set<() => void | Promise<void>>();
export let shutdownSignalReceived: NodeJS.Signals | null = null;
export let shutdownRunning = false;

export function signalExitCode(signal: NodeJS.Signals): number {
  if (signal === "SIGINT") return 130;
  if (signal === "SIGTERM") return 143;
  return 1;
}

export function registerShutdownCallback(callback: () => void | Promise<void>): () => void {
  SHUTDOWN_CALLBACKS.add(callback);
  return () => {
    SHUTDOWN_CALLBACKS.delete(callback);
  };
}

export async function runShutdownCallbacks(signal: NodeJS.Signals): Promise<void> {
  if (shutdownRunning) return;
  shutdownRunning = true;

  const callbacks = Array.from(SHUTDOWN_CALLBACKS);
  SHUTDOWN_CALLBACKS.clear();

  writeDebugLine(
    "process.signal",
    {
      signal,
      callbackCount: callbacks.length,
    },
    undefined,
  );

  for (const callback of callbacks) {
    try {
      await Promise.resolve(callback());
    } catch (error) {
      writeDebugLine(
        "process.signal.callback_error",
        {
          signal,
          message: toErrorText(error),
        },
        undefined,
      );
    }
  }
}

const defaultSignalHandlers = new Map<NodeJS.Signals, () => void>();

export function installSignalHandler(signal: NodeJS.Signals): void {
  if (defaultSignalHandlers.has(signal)) return;
  const handler = () => {
    if (shutdownSignalReceived) return;
    shutdownSignalReceived = signal;

    const exitCode = signalExitCode(signal);
    const forceExitMs = parsePositiveIntFromEnv("OPENZCA_SIGNAL_FORCE_EXIT_MS", 1_500);
    const forceTimer = setTimeout(() => {
      process.exit(exitCode);
    }, forceExitMs);
    forceTimer.unref();

    void runShutdownCallbacks(signal).finally(() => {
      clearTimeout(forceTimer);
      process.exit(exitCode);
    });
  };
  defaultSignalHandlers.set(signal, handler);
  process.on(signal, handler);
}

/** The CLI's SIGINT/SIGTERM handling: run shutdown callbacks, then exit 130/143. */
export function installDefaultSignalHandlers(): void {
  installSignalHandler("SIGINT");
  installSignalHandler("SIGTERM");
}

/** For long-running commands with their own shutdown (zca serve). */
export function removeDefaultSignalHandlers(): void {
  for (const [signal, handler] of defaultSignalHandlers) {
    process.off(signal, handler);
  }
  defaultSignalHandlers.clear();
}

export async function withTimeout<T>(task: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<T>((_, reject) => {
      timeoutId = setTimeout(() => reject(new Error(message)), timeoutMs);
    });
    return await Promise.race([task, timeout]);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function toEpochSeconds(input: unknown): number {
  const numeric =
    typeof input === "number"
      ? input
      : typeof input === "string"
        ? Number(input)
        : Number.NaN;

  if (!Number.isFinite(numeric) || numeric <= 0) {
    return Math.floor(Date.now() / 1000);
  }

  if (numeric > 10_000_000_000) {
    return Math.floor(numeric / 1000);
  }

  return Math.floor(numeric);
}

export function toEpochMs(input: unknown): number {
  const numeric =
    typeof input === "number"
      ? input
      : typeof input === "string"
        ? Number(input)
        : Number.NaN;

  if (!Number.isFinite(numeric) || numeric <= 0) {
    return Date.now();
  }

  if (numeric < 10_000_000_000) {
    return Math.floor(numeric * 1000);
  }

  return Math.floor(numeric);
}

export function parseNonNegativeIntOption(label: string, value?: string): number | undefined {
  if (!value || !value.trim()) return undefined;
  const parsed = Number(value.trim());
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new OpError("bad_request", `${label} must be a non-negative number.`);
  }
  return Math.trunc(parsed);
}

export function parsePositiveIntOption(label: string, value?: string): number | undefined {
  if (!value || !value.trim()) return undefined;
  const parsed = Number(value.trim());
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new OpError("bad_request", `${label} must be a positive number.`);
  }
  return Math.trunc(parsed);
}
