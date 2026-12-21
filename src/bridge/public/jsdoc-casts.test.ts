/**
 * Portkey's JS has no JSDoc casts (`/** @type {T} *\/ (expr)`) but two kinds: a literal start
 * value, which only supplies a generic argument JS has no syntax for (`useRef(… (null))`), and
 * the one trusted read of a bridge body (`bridgeBody`, bridge-json.js). Anything else reads a
 * value as a type nothing checked: narrow it (`instanceof`, `typeof`, `in`) or parse it field
 * by field instead (docs/portkey.md § Typed bridge responses).
 */
import { expect, test } from "bun:test";
import { Glob } from "bun";

const ROOT = `${import.meta.dir}/../..`;
const START_VALUE = /^(null|undefined|\[\]|new (Map|Set|WeakMap|WeakSet)\(\))$/;
// The typecheck doesn't check a string literal against a literal union in a JSDoc cast, so a
// quoted start value passes only when its type names that literal or is plain string.
const STRING_START = /^("[^"]*"|'[^']*')$/;
const literalFits = (type: string, expr: string) =>
  /(^|[^\w"'{])string([^\w"'}]|$)/.test(type) || type.includes(`"${expr.slice(1, -1)}"`) || type.includes(`'${expr.slice(1, -1)}'`);
const TRUSTED = new Set(["bridge/public/bridge-json.js: {T} (JSON.parse(text))"]);

/** Every `/** @type {T} *\/ (expr)` in `src`, as its type and its expression on one line. */
function casts(src: string): { type: string; expr: string; line: number }[] {
  const found = [];
  const open = /\/\*\*(?:(?!\*\/)[\s\S])*?@type\s*\{/g; // the tag anywhere in the comment, on any of its lines
  for (let m = open.exec(src); m; m = open.exec(src)) {
    let i = m.index + m[0].length;
    for (let depth = 1; depth && i < src.length; i++) depth += src[i] === "{" ? 1 : src[i] === "}" ? -1 : 0;
    const type = src.slice(m.index + m[0].length, i - 1).trim();
    const close = src.indexOf("*/", i);
    if (close < 0 || src.slice(i, close).replace(/\*/g, "").trim()) continue; // more JSDoc after the type: not a bare cast
    let j = close + 2;
    while (/\s/.test(src[j] ?? "")) j++;
    if (src[j] !== "(") continue; // a declaration or parameter annotation
    let k = j + 1;
    let quote = "";
    for (let depth = 1; depth && k < src.length; k++) {
      const c = src[k];
      if (quote) {
        if (c === "\\") k++;
        else if (c === quote) quote = "";
      } else if (c === '"' || c === "'" || c === "`") quote = c;
      else if (c === "(") depth++;
      else if (c === ")") depth--;
    }
    const expr = src
      .slice(j + 1, k - 1)
      .replace(/\s+/g, " ")
      .trim();
    found.push({ type, expr, line: src.slice(0, m.index).split("\n").length });
  }
  return found;
}

test("portkey's JS casts only literal start values and the one bridge-body read", async () => {
  const allowed: string[] = [];
  const offending: string[] = [];
  for (const dir of ["bridge/public", "shared"]) {
    for (const file of new Glob("**/*.js").scanSync(`${ROOT}/${dir}`)) {
      if (file.startsWith("vendor/")) continue;
      for (const c of casts(await Bun.file(`${ROOT}/${dir}/${file}`).text())) {
        const at = `${dir}/${file}: {${c.type}} (${c.expr})`;
        const fits = START_VALUE.test(c.expr) || (STRING_START.test(c.expr) && literalFits(c.type, c.expr));
        if (c.type === "const" || fits || TRUSTED.has(at)) allowed.push(at);
        else offending.push(`${dir}/${file}:${c.line} {${c.type}} (${c.expr.slice(0, 80)})`);
      }
    }
  }
  expect(allowed.length).toBeGreaterThan(20); // the scan found the start values
  expect(offending).toEqual([]);
});

test("the scan tells a cast from an annotation", () => {
  const src = [
    "const a = /** @type {HTMLElement} */ (document.body);",
    "const b = useRef(/** @type {Map<string, number[]>} */ (new Map()));",
    "/** @type {number} */ const c = 1;",
    "const d = (/** @type {string} */ s) => s;",
    'const e = /** @type {{ x: (number | null) }} */ (f("("));',
    "const g = /**",
    " * @type {HTMLInputElement}",
    " */ (el);",
    "const h = /** Why. @type {Node} */ (n);",
    "/**",
    " * @type {number}",
    " */",
    "const i = 1;",
  ].join("\n");
  expect(casts(src).map((c) => [c.type, c.expr])).toEqual([
    ["HTMLElement", "document.body"],
    ["Map<string, number[]>", "new Map()"],
    ["{ x: (number | null) }", 'f("(")'],
    ["HTMLInputElement", "el"],
    ["Node", "n"],
  ]);
});

test("a quoted start value passes only for a type that admits it", () => {
  expect(literalFits('"a" | "b"', '"a"')).toBe(true);
  expect(literalFits("string | null", '"zzz"')).toBe(true);
  expect(literalFits('"a" | "b"', '"zzz"')).toBe(false);
  expect(literalFits("Substring", '"zzz"')).toBe(false);
  expect(literalFits("`p-${string}`", '"zzz"')).toBe(false);
});
