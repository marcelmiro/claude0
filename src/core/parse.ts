import { traceCatch } from "./debug";
/**
 * Shape checks for parsed JSON, which is `unknown` (src/strict-json.d.ts). claude0's own files
 * are read through small parsers built from these: each keeps a field only when it has the
 * written type, and a file that doesn't parse falls back to the reader's default, the same
 * reset any format change gets. Claude Code's formats go through `core/claude-formats.ts`.
 */

/** The parsed value, or undefined when `text` isn't JSON. */
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (err) {
    traceCatch(err);
    return undefined;
  }
}

/** A JSON object: not null, not an array. */
export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

interface JsonTypes {
  string: string;
  number: number;
  boolean: boolean;
}

/** Whether `v[key]` has JSON type `type`: `v` then stands for a type that requires that field and marks its other fields optional. */
export function has<K extends string, T extends keyof JsonTypes>(
  v: Record<string, unknown>,
  key: K,
  type: T,
): v is Record<string, unknown> & { [P in K]: JsonTypes[T] } {
  return typeof v[key] === type;
}

/** Whether `s` is one of `values`' keys: a `Record` over a union, so a member missing from it fails to compile. */
export function isOneOf<T extends string>(s: unknown, values: Readonly<Record<T, unknown>>): s is T {
  return typeof s === "string" && Object.hasOwn(values, s);
}

/** Whether `v[key]` is one of `values`' keys (`isOneOf`). */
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

/** The strings of an array, or undefined when `v` isn't an array. */
export function strings(v: unknown): string[] | undefined {
  return Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : undefined;
}

/** The entries of an object whose values have JSON type `type`; undefined when `v` isn't an object. */
export function recordOf<T extends keyof JsonTypes>(v: unknown, type: T): Record<string, JsonTypes[T]> | undefined {
  if (!isRecord(v)) return undefined;
  const out: Record<string, JsonTypes[T]> = {};
  for (const [k, x] of Object.entries(v)) if (isJsonType(x, type)) out[k] = x;
  return out;
}

function isJsonType<T extends keyof JsonTypes>(x: unknown, type: T): x is JsonTypes[T] {
  return typeof x === type;
}
