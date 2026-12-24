import { traceCatch } from "./debug";
/**
 * claude0's own files are read through small parsers built from these: each keeps a field only when
 * it has the written type, and a file that doesn't parse falls back to the reader's default. Claude
 * Code's formats go through `core/claude-formats.ts`.
 */

/** Undefined when `text` isn't JSON. */
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (err) {
    traceCatch(err);
    return undefined;
  }
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

interface JsonTypes {
  string: string;
  number: number;
  boolean: boolean;
}

export function has<K extends string, T extends keyof JsonTypes>(
  v: Record<string, unknown>,
  key: K,
  type: T,
): v is Record<string, unknown> & { [P in K]: JsonTypes[T] } {
  return typeof v[key] === type;
}

/** `values` is a `Record` over a union, so a member missing from it fails to compile. */
export function isOneOf<T extends string>(s: unknown, values: Readonly<Record<T, unknown>>): s is T {
  return typeof s === "string" && Object.hasOwn(values, s);
}

export function hasOneOf<K extends string, T extends string>(
  v: Record<string, unknown>,
  key: K,
  values: Readonly<Record<T, unknown>>,
): v is Record<string, unknown> & { [P in K]: T } {
  return isOneOf(v[key], values);
}

export function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

export function num(v: unknown): number | undefined {
  return typeof v === "number" ? v : undefined;
}

export function bool(v: unknown): boolean | undefined {
  return typeof v === "boolean" ? v : undefined;
}

export function strings(v: unknown): string[] | undefined {
  return Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : undefined;
}

export function recordOf<T extends keyof JsonTypes>(v: unknown, type: T): Record<string, JsonTypes[T]> | undefined {
  if (!isRecord(v)) return undefined;
  const out: Record<string, JsonTypes[T]> = {};
  for (const [k, x] of Object.entries(v)) if (isJsonType(x, type)) out[k] = x;
  return out;
}

function isJsonType<T extends keyof JsonTypes>(x: unknown, type: T): x is JsonTypes[T] {
  return typeof x === type;
}
