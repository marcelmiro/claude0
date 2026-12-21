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

// The read-only report page must not load the inbox, push or stream modules: their
// load-time listeners (data.js's pagehide save, net.js's fetch wrapper) change session state.
test("the report document's import graph stays clear of inbox, push and stream modules", async () => {
  const graph = await localImports();
  const reached = new Set<string>();
  const visit = (file: string) => {
    if (reached.has(file)) return;
    reached.add(file);
    for (const dep of graph.get(file) ?? []) visit(dep);
  };
  visit("report-document.js");

  expect(reached.has("lightbox.js")).toBe(true); // the walk followed imports
  expect([...reached].filter((file) => ["data.js", "net.js", "push.js", "stream.js"].includes(file))).toEqual([]);
});
