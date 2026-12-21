/**
 * Catches that drop their error unseen: `catch {`, `catch (_e)` or `catch (_e: unknown)`, and a
 * promise `.catch(…)` whose argument isn't an arrow with a named parameter (`() =>`, `(_e) =>`,
 * a function reference, a `function` expression). What passes binds the error, and
 * `no-unused-vars` (caughtErrors: all) fails a binding nothing uses — so every caught error is
 * traced, logged, inspected or rethrown. Not checked: a `.then(ok, onError)` rejection handler,
 * a form no code here uses.
 * Also traceCatch in a tail position (`.catch(traceCatch)`, `=> traceCatch(e)`, `return
 * traceCatch(e)`): JavaScriptCore's proper tail calls drop the caller's frame, and with it the
 * call site traceCatch records. core/debug.ts is exempt: it is what traceCatch writes through.
 */

const QUIET = [
  /\bcatch\s*\{/,
  /\bcatch\s*\(\s*_\w*\s*(?::[^)]*)?\)/,
  /\.catch\((?!\s*(?:async\s*)?(?:\(\s*[A-Za-z$][\w$]*\s*(?::[^)]*)?\)|[A-Za-z$][\w$]*)\s*=>|\s*$)/,
  /\.catch\(\s*traceCatch\s*\)|=>\s*traceCatch\(|\breturn\s+traceCatch\(/,
];
export const EXEMPT = new Set(["src/core/debug.ts"]);

/** 1-based line numbers of the quiet catches in a file's source; comments are skipped. */
export function quietCatches(source: string): number[] {
  const lines: number[] = [];
  let inBlock = false;
  source.split("\n").forEach((raw, i) => {
    let line = raw;
    if (inBlock) {
      const end = line.indexOf("*/");
      if (end < 0) return;
      line = line.slice(end + 2);
      inBlock = false;
    }
    line = line.replace(/\/\*.*?\*\//g, "");
    const open = line.indexOf("/*");
    if (open >= 0) {
      line = line.slice(0, open);
      inBlock = true;
    }
    line = line.replace(/(^|[^:"'`])\/\/.*$/, "$1");
    if (QUIET.some((re) => re.test(line))) lines.push(i + 1);
  });
  return lines;
}
