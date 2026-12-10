// Debug log lines (--debug, --debug-file, OPENZCA_DEBUG) shared by the CLI and the HTTP server.
import fsSync from "node:fs";
import path from "node:path";

import { APP_HOME } from "./store.js";
import { normalizeMediaInput } from "./media.js";


/** Anything that carries the global --debug/--debug-file options: a Commander command or a server scope. */
export type DebugScope = {
  opts(): Record<string, unknown>;
  optsWithGlobals?: () => Record<string, unknown>;
  name(): string;
  parent?: DebugScope | null;
};

let rootDebugScope: DebugScope | undefined;

/** Scope used when a debug line is written without one (the CLI root program). */
export function setRootDebugScope(scope: DebugScope | undefined): void {
  rootDebugScope = scope;
}

export type DebugOptions = {
  debug?: boolean;
  debugFile?: string;
  profile?: string;
};

export function parseDebugFlag(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

export function commandPathLabel(command?: DebugScope): string | undefined {
  if (!command) return undefined;
  const names: string[] = [];
  let current: DebugScope | null = command;
  while (current) {
    const name = current.name();
    if (name) {
      names.unshift(name);
    }
    current = current.parent ?? null;
  }
  return names.join(" ");
}

export function getDebugOptions(command?: DebugScope): DebugOptions {
  if (command) {
    if (typeof command.optsWithGlobals === "function") {
      return command.optsWithGlobals() as DebugOptions;
    }
    return command.opts() as DebugOptions;
  }
  if (typeof rootDebugScope?.optsWithGlobals === "function") {
    return rootDebugScope?.optsWithGlobals() as DebugOptions;
  }
  return (rootDebugScope?.opts() ?? {}) as DebugOptions;
}

export function resolveDebugEnabled(command?: DebugScope): boolean {
  if (parseDebugFlag(process.env.OPENZCA_DEBUG)) {
    return true;
  }
  return Boolean(getDebugOptions(command).debug);
}

export function resolveDebugFilePath(command?: DebugScope): string {
  const options = getDebugOptions(command);
  const configured =
    options.debugFile?.trim() ||
    process.env.OPENZCA_DEBUG_FILE?.trim() ||
    path.join(APP_HOME, "logs", "openzca-debug.log");
  const normalized = normalizeMediaInput(configured);
  return path.isAbsolute(normalized) ? normalized : path.resolve(process.cwd(), normalized);
}

export function writeDebugLine(
  event: string,
  details?: Record<string, unknown>,
  command?: DebugScope,
): void {
  if (!resolveDebugEnabled(command)) {
    return;
  }
  const payload = details ? JSON.stringify(details) : "";
  const line = `${new Date().toISOString()} ${event}${payload ? ` ${payload}` : ""}\n`;
  const filePath = resolveDebugFilePath(command);
  try {
    fsSync.mkdirSync(path.dirname(filePath), { recursive: true });
    fsSync.appendFileSync(filePath, line, "utf8");
  } catch {
    // Best effort debug logging; never fail command execution.
  }
}
