/**
 * Doc comments that describe nothing: a `/** … *\/` block with another right below it. It
 * happens when a function is inserted between a comment and its owner, and the comment then reads
 * as the new neighbour's. `@typedef`/`@import` blocks stand on their own, and a blank line ends a
 * file's header. Returns the 1-based line each such block starts on.
 */
export function detachedComments(source: string): number[] {
  const found: number[] = [];
  let start = -1; // the open or just-closed block's first line
  let closed = false;
  const lines = source.split("\n");
  for (const [i, line] of lines.entries()) {
    const opens = /^\s*\/\*\*/.test(line);
    if (opens && closed && !/@(?:typedef|import|template|callback)\b/.test(lines.slice(start, i).join("\n"))) found.push(start + 1);
    if (opens) start = i;
    closed = start !== -1 && /\*\/\s*$/.test(line);
    if (closed) continue;
    if (start !== -1 && !opens && !/^\s*\*/.test(line)) start = -1;
  }
  return found;
}
