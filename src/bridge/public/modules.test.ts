/**
 * Portkey's modules import each other without cycles (docs/portkey.md § Modules): a cycle
 * lets load-time code read a binding before its module has run, which throws on boot.
 */
import { test, expect } from "bun:test";

async function localImports(): Promise<Map<string, string[]>> {
  const graph = new Map<string, string[]>();
  for (const file of new Bun.Glob("*.js").scanSync(import.meta.dir)) {
    if (file === "sw.js") continue;
    const src = await Bun.file(`${import.meta.dir}/${file}`).text();
    graph.set(
      file,
      [...src.matchAll(/^import [^;]* from "\.\/([^"]+)";/gm)].map((m) => m[1]!),
    );
  }
  return graph;
}

test("the page's modules import each other without cycles", async () => {
  const graph = await localImports();
  const done = new Set<string>();
  const path: string[] = [];
  const cycles: string[] = [];
  const visit = (file: string) => {
    if (done.has(file)) return;
    const at = path.indexOf(file);
    if (at >= 0) return void cycles.push([...path.slice(at), file].join(" → "));
    path.push(file);
    for (const dep of graph.get(file) ?? []) visit(dep);
    path.pop();
    done.add(file);
  };
  for (const file of graph.keys()) visit(file);

  expect([...graph.values()].flat().length).toBeGreaterThan(50); // the regex found the imports
  expect(cycles).toEqual([]);
});
