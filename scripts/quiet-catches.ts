/**
 * Catches that drop their error unseen: `catch {`, `catch (_e)`, and a promise `.catch(() => …)`
 * or `.catch((_e) => …)`. Anything else binds the error, and `no-unused-vars` (caughtErrors: all)
 * fails a binding nothing uses — so every caught error is traced, logged, inspected or rethrown.
 * Also traceCatch in a tail position (`.catch(traceCatch)`, `=> traceCatch(e)`, `return
 * traceCatch(e)`): JavaScriptCore's proper tail calls drop the caller's frame, and with it the
 * call site traceCatch records. core/debug.ts is exempt: it is what traceCatch writes through.
 */

const QUIET = [
  /\bcatch\s*\{/,
  /\bcatch\s*\(\s*_\w*\s*\)/,
  /\.catch\(\s*(?:\(\s*(?:_\w*(?:\s*:\s*\w+)?)?\s*\)|_\w*)\s*=>/,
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
