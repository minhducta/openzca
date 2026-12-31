import { badRequest } from "./errors.js";

/**
 * What openzca tells Zalo it is, on every request. Fixed on purpose: the values change only by an environment
 * variable, never by reading Zalo Web at login.
 */
const DEFAULT_API_TYPE = 30;
const DEFAULT_API_VERSION = 685;

export const API_TYPE_ENV = "OPENZCA_ZALO_API_TYPE";
export const API_VERSION_ENV = "OPENZCA_ZALO_API_VERSION";

/** Unset and empty mean the default (compose files pass empty values); anything else has to be valid. */
function readPositiveInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  if (!/^[1-9]\d{0,5}$/.test(raw)) {
    throw badRequest(`${name} must be a positive integer of at most 6 digits, got ${JSON.stringify(raw)}`);
  }
  return Number(raw);
}

export function resolveZaloApiVersion(env: NodeJS.ProcessEnv = process.env): { apiType: number; apiVersion: number } {
  return {
    apiType: readPositiveInt(env, API_TYPE_ENV, DEFAULT_API_TYPE),
    apiVersion: readPositiveInt(env, API_VERSION_ENV, DEFAULT_API_VERSION),
  };
}
