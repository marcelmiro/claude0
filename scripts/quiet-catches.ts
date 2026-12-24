/**
 * Catches that can swallow an error without tracing it. A `catch` block, a `.catch(…)` handler
 * and a `.then(ok, onError)` rejection handler must each call `traceCatch(<its error>)`, pass
 * that error to `reject`, or only rethrow (end in a statement-level `throw`, with no return,
 * continue or break); a nested catch's or handler's own trace doesn't count, and a handler must
 * be an arrow. An error callback (a socket's `error(s, err) {…}`, `error: (s, err) => …` or `error: function (s, err) {…}`, and an
 * `.on("error", …)`/`.once("error", …)` listener) must handle one of its named parameters the same way.
 * On top of that, `catch {`, `catch (_e)`,
 * and a `.catch(…)` argument that isn't an arrow with a named parameter are flagged outright.
 * Not checked: a `close` callback's optional error, and `onerror =` assignments.
 * Also traceCatch in a tail position (`.catch(traceCatch)`, `=> traceCatch(e)`, `return
 * traceCatch(e)`): JavaScriptCore's proper tail calls drop the caller's frame, and with it the
 * call site traceCatch records. Exempt: core/debug.ts and portkey's trace.js, which traceCatch
 * runs through, and the catches inside a function named traceCatch (the service worker's own).
 */

const QUIET = [
  /\bcatch\s*\{/,
  /\bcatch\s*\(\s*_\w*\s*(?::[^)]*)?\)/,
  /\.catch\((?!\s*(?:async\s*)?(?:\(\s*[A-Za-z$][\w$]*\s*(?::[^)]*)?\)|[A-Za-z$][\w$]*)\s*=>)/,
  /\.catch\(\s*traceCatch\s*\)|=>\s*traceCatch\(|\breturn\s+traceCatch\(/,
];
export const EXEMPT = new Set(["src/core/debug.ts", "src/bridge/public/trace.js"]);

/**
 * The source with comment text and string, template and regex literal contents blanked to spaces,
 * line breaks kept: a `/*` in a glob string or a `catch {` in a message must neither hide code
 * from the patterns nor match them. Template `${…}` interpolations stay code.
 */
export function codeOnly(src: string): string {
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

const rethrowsOnly = (body: string) => /(^|[;{}])\s*throw\b[^;]*;\s*$/.test(body.trim()) && !/\b(?:return|continue|break)\b/.test(body);

/** The body with nested catch blocks and .catch/.then argument lists cut out: their traces are their own. */
function ownCode(body: string): string {
  for (const re of [/\bcatch\s*\([^)]*\)\s*\{/g, /\.(?:catch|then)\(/g])
    for (const m of [...body.matchAll(re)].reverse())
      body = body.slice(0, m.index) + body.slice(closing(body, m.index + m[0].length - 1) + 1);
  return body;
}

/** Whether a catch body (or a handler body) traces `name`, passes it to reject, or only rethrows. */
function handles(body: string, name: string): boolean {
  const own = ownCode(body);
  const id = name.replace(/\$/g, "\\$");
  return new RegExp(`\\b(?:traceCatch|reject)\\(\\s*${id}\\b`).test(own) || rethrowsOnly(own);
}

/** An arrow handler's parameter and body (a block's inside, or the expression), or null for anything else. */
function arrow(handler: string): { name: string; body: string } | null {
  const m = /^\s*(?:async\s*)?(?:\(\s*([A-Za-z$][\w$]*)[^)]*\)(?:\s*:[^=]+?)?|([A-Za-z$][\w$]*))\s*=>\s*([\s\S]*)$/.exec(handler);
  const name = m?.[1] ?? m?.[2];
  if (!m || !name) return null;
  const rest = (m[3] ?? "").trim();
  return { name, body: rest.startsWith("{") ? rest.slice(1, closing(rest, 0)) : rest };
}

/** The named (not `_`-prefixed) parameters and body of the method shorthand, function expression or arrow whose parameter list starts at `at`, or null. An expression body runs to the end of its line. */
function callback(text: string, at: number): { names: string[]; body: string } | null {
  const m =
    /^\s*(?:async\s*)?(?:function\b\s*(?:[A-Za-z$][\w$]*\s*)?)?(?:\(([^)]*)\)|([A-Za-z$][\w$]*)(?=\s*=>))(?:\s*:[^={]+?)?\s*(?:=>)?\s*/.exec(
      text.slice(at),
    );
  if (!m) return null;
  const names = (m[1] ?? m[2] ?? "")
    .split(",")
    .map((p) => /^\s*([A-Za-z$][\w$]*)/.exec(p)?.[1] ?? "")
    .filter((n) => n && !n.startsWith("_"));
  const from = at + m[0].length;
  const end = text[from] === "{" ? closing(text, from) : text.indexOf("\n", from);
  return { names, body: text.slice(text[from] === "{" ? from + 1 : from, end < 0 ? text.length : end) };
}

/** 1-based line numbers of the quiet catches in a file's source, matched across lines (a handler may start on the line after `.catch(`). */
export function quietCatches(source: string): number[] {
  const text = codeOnly(source);
  const lines = new Set<number>();
  const at = (index: number) => lines.add(text.slice(0, index).split("\n").length);
  for (const re of QUIET) for (const m of text.matchAll(new RegExp(re.source, "g"))) at(m.index);
  for (const m of text.matchAll(/\bcatch\s*\(\s*([A-Za-z$][\w$]*)[^)]*\)\s*\{/g)) {
    const open = m.index + m[0].length - 1;
    if (!handles(text.slice(open + 1, closing(text, open)), m[1] ?? "")) at(m.index);
  }
  for (const m of text.matchAll(/\.(catch|then)\(/g)) {
    const handler = callArgs(text, m.index + m[0].length - 1)[m[1] === "catch" ? 0 : 1];
    if (handler === undefined) continue;
    const fn = arrow(handler);
    if (!fn || !handles(fn.body, fn.name)) at(m.index);
  }
  const quietCallback = (fn: ReturnType<typeof callback>) => !fn || !fn.names.some((n) => handles(fn.body, n));
  for (const m of text.matchAll(/(?<![.\w$])error\s*\(/g)) {
    const params = m.index + m[0].length - 1;
    const isMethod = /^\s*(?::[^;{}()=]*)?\{/.test(text.slice(closing(text, params) + 1));
    if (isMethod && quietCallback(callback(text, params))) at(m.index);
  }
  for (const m of text.matchAll(/\berror\s*:\s*(?=(?:async\s*)?(?:function\b|(?:\([^)]*\)(?:\s*:[^={]+?)?|[A-Za-z$][\w$]*)\s*=>))/g))
    if (quietCallback(callback(text, m.index + m[0].length))) at(m.index);
  // The event name is string content, blanked in `text`: match it in the source, at an offset that is code.
  for (const m of source.matchAll(/\.(?:on|once)\(\s*(["'])error\1\s*,/g)) {
    if (text[m.index] !== ".") continue;
    const handler = callArgs(text, m.index + m[0].indexOf("("))[1];
    if (handler !== undefined && quietCallback(callback(handler, 0))) at(m.index);
  }
  // A tracer's own catches can't trace into themselves.
  const tracer = [...text.matchAll(/\bfunction traceCatch\s*\([^)]*\)\s*\{/g)].map((m): [number, number] => {
    const open = m.index + m[0].length - 1;
    return [lineOf(text, m.index), lineOf(text, closing(text, open))];
  });
  return [...lines].filter((l) => !tracer.some(([from, to]) => l >= from && l <= to)).sort((a, b) => a - b);
}

/** 1-based line number of an index in the text. */
const lineOf = (text: string, index: number) => text.slice(0, index).split("\n").length;
