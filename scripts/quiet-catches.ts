/**
 * Catches that can swallow an error without tracing it. A `catch` block must call traceCatch
 * unless it only rethrows (ends in a statement-level `throw`, with no return, continue or
 * break); a `.catch(…)` handler or a `.then(ok, onError)` rejection handler must call
 * traceCatch, rethrow, or pass the error to `reject`. On top of that, `catch {`, `catch (_e)`,
 * and a `.catch(…)` argument that isn't an arrow with a named parameter are flagged outright.
 * Not checked: error callbacks passed as properties or listeners (a socket's `error:`, `.on("error")`).
 * Also traceCatch in a tail position (`.catch(traceCatch)`, `=> traceCatch(e)`, `return
 * traceCatch(e)`): JavaScriptCore's proper tail calls drop the caller's frame, and with it the
 * call site traceCatch records. core/debug.ts is exempt: it is what traceCatch writes through.
 */

const QUIET = [
  /\bcatch\s*\{/,
  /\bcatch\s*\(\s*_\w*\s*(?::[^)]*)?\)/,
  /\.catch\((?!\s*(?:async\s*)?(?:\(\s*[A-Za-z$][\w$]*\s*(?::[^)]*)?\)|[A-Za-z$][\w$]*)\s*=>)/,
  /\.catch\(\s*traceCatch\s*\)|=>\s*traceCatch\(|\breturn\s+traceCatch\(/,
];
export const EXEMPT = new Set(["src/core/debug.ts"]);

/**
 * The source with comment text and string, template and regex literal contents blanked to spaces,
 * line breaks kept: a `/*` in a glob string or a `catch {` in a message must neither hide code
 * from the patterns nor match them. Template `${…}` interpolations stay code.
 */
function codeOnly(src: string): string {
  const out = src.split("");
  const blank = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (out[k] !== "\n") out[k] = " ";
  };
  const interp: number[] = []; // brace depth at each open `${`
  let depth = 0;
  let prev = ""; // last non-space code character: a `/` after a value is division, not a regex
  let i = 0;
  // From `from` (just past a backtick or an interpolation's `}`), blank template text up to the closing backtick or the next `${`.
  const template = (from: number) => {
    let j = from;
    while (j < src.length && src[j] !== "`" && !(src[j] === "$" && src[j + 1] === "{")) j += src[j] === "\\" ? 2 : 1;
    blank(from, j);
    if (src[j] === "$") {
      interp.push(depth);
      return j + 2;
    }
    prev = "`";
    return j + 1;
  };
  while (i < src.length) {
    const c = src[i] ?? "";
    const next = src[i + 1];
    if (c === "/" && (next === "/" || next === "*")) {
      const e = next === "/" ? src.indexOf("\n", i) : src.indexOf("*/", i + 2);
      const end = e < 0 ? src.length : next === "/" ? e : e + 2;
      blank(i, end);
      i = end;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < src.length && src[j] !== c && src[j] !== "\n") j += src[j] === "\\" ? 2 : 1;
      blank(i + 1, j);
      prev = c;
      i = j + 1;
    } else if (c === "`") i = template(i + 1);
    else if (c === "}" && interp.at(-1) === depth) {
      interp.pop();
      i = template(i + 1);
    } else if (
      c === "/" &&
      (prev === "" ||
        "(,=:[!&|?{};+-*%<>~^".includes(prev) ||
        /\b(?:return|typeof|case|void|yield|await|in|of)\s*$/.test(src.slice(Math.max(0, i - 8), i)))
    ) {
      let j = i + 1;
      let inClass = false;
      while (j < src.length && src[j] !== "\n" && (src[j] !== "/" || inClass)) {
        if (src[j] === "\\") j++;
        else if (src[j] === "[") inClass = true;
        else if (src[j] === "]") inClass = false;
        j++;
      }
      blank(i + 1, j);
      prev = "a";
      i = j + 1;
    } else {
      if (c === "{") depth++;
      else if (c === "}") depth--;
      if (c.trim()) prev = c;
      i++;
    }
  }
  return out.join("");
}

/** Index of the bracket closing the one at `open` in blanked code, or the end of the text. */
function closing(text: string, open: number): number {
  const shut = text[open] === "(" ? ")" : "}";
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === text[open]) depth++;
    else if (text[i] === shut && --depth === 0) return i;
  }
  return text.length;
}

/** The top-level arguments of the call whose `(` is at `open`. */
function callArgs(text: string, open: number): string[] {
  const inner = text.slice(open + 1, closing(text, open));
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i] ?? "";
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    else if (c === "," && depth === 0) {
      parts.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(inner.slice(start));
  return parts.filter((p) => p.trim());
}

const HANDLED = /\btraceCatch\(|\bthrow\b|\breject\(/;
const rethrowsOnly = (body: string) => /(^|[;{}])\s*throw\b[^;]*;\s*$/.test(body.trim()) && !/\b(?:return|continue|break)\b/.test(body);

/** 1-based line numbers of the quiet catches in a file's source, matched across lines (a handler may start on the line after `.catch(`). */
export function quietCatches(source: string): number[] {
  const text = codeOnly(source);
  const lines = new Set<number>();
  const at = (index: number) => lines.add(text.slice(0, index).split("\n").length);
  for (const re of QUIET) for (const m of text.matchAll(new RegExp(re.source, "g"))) at(m.index);
  for (const m of text.matchAll(/\bcatch\s*\([^)]*\)\s*\{/g)) {
    const open = m.index + m[0].length - 1;
    // A nested catch's own trace doesn't count for this one.
    let body = text.slice(open + 1, closing(text, open));
    for (const inner of [...body.matchAll(/\bcatch\s*\([^)]*\)\s*\{/g)].reverse()) {
      const innerOpen = inner.index + inner[0].length - 1;
      body = body.slice(0, inner.index) + body.slice(closing(body, innerOpen) + 1);
    }
    if (!/\btraceCatch\(/.test(body) && !rethrowsOnly(body)) at(m.index);
  }
  for (const m of text.matchAll(/\.(catch|then)\(/g)) {
    const handler = callArgs(text, m.index + m[0].length - 1)[m[1] === "catch" ? 0 : 1];
    if (handler !== undefined && !HANDLED.test(handler)) at(m.index);
  }
  return [...lines].sort((a, b) => a - b);
}
