import { codeOnly } from "./quiet-catches";

const EXPORT = /^export (?:async )?(?:function\*?|const|let|class|type|interface|enum) (\w+)/gm;
const isTest = (file: string) => /\.test\.[jt]s$/.test(file) || file.startsWith("test/");

/**
 * Exports no other file names: the `export` is needless, and often so is the thing. A test's use
 * counts, since pinning an internal is a reason to export it. In a TypeScript file a mention in a
 * comment or string doesn't count; in a JavaScript or HTML one it does, because JSDoc types are
 * uses. Matching is by name alone, so an export that shares its name with something else passes.
 * `files` maps each path to its source, and must hold the whole repo.
 */
export function unusedExports(files: Map<string, string>): { file: string; line: number; name: string }[] {
  const words = new Map([...files].map(([f, src]) => [f, new Set((f.endsWith(".ts") ? codeOnly(src) : src).match(/\w+/g))]));
  const found: { file: string; line: number; name: string }[] = [];
  for (const [file, src] of files) {
    if (isTest(file)) continue;
    for (const m of src.matchAll(EXPORT)) {
      const name = m[1] ?? "";
      if (![...words].some(([f, w]) => f !== file && w.has(name))) {
        found.push({ file, line: src.slice(0, m.index).split("\n").length, name });
      }
    }
  }
  return found;
}
