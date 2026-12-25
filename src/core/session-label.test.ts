import { test, expect } from "bun:test";
import { disambiguateByRepo } from "./session-label";

/** Each session as `<id> <name>`, in repo "r" unless it reads `<id>@<repo> <name>`. */
function labels(sessions: string[], firstNamed: string[]): string[] {
  const items = sessions.map((s) => {
    const [, id = "", repo = "r", name = ""] = s.match(/^(\w+)(?:@(\w+))? ?(.*)$/) ?? [];
    return { id, repo, name };
  });
  return [...disambiguateByRepo(items, new Map(firstNamed.map((id, i) => [id, i])))].map(([id, name]) => `${id} ${name}`.trim()).sort();
}

test.each<[string, string[], string[], string[]]>([
  ["a session on two panes doesn't collide with itself", ["a x", "a x", "b y"], [], ["a x", "b y"]],
  ["unnamed sessions stay unnamed", ["a", "b"], [], ["a", "b"]],
  ["collisions are numbered by id, whatever the input order", ["c x", "a x", "b x"], [], ["a x", "b x 2", "c x 3"]],
  ["a suffix skips a name that already exists literally", ["a x", "b x", "c x 2"], [], ["a x", "b x 3", "c x 2"]],
  ["the same name in another repo is no collision", ["a@one x", "b@one x", "c@two x"], [], ["a x", "b x 2", "c x"]],
  // A fork can have a lower id than its parent and must still take the suffix.
  ["the earliest named keeps the base name", ["fork x", "parent x"], ["parent", "fork"], ["fork x 2", "parent x"]],
  ["sessions with no known order follow, by id", ["b x", "a x", "z x"], ["z"], ["a x 2", "b x 3", "z x"]],
])("%s", (_, sessions, firstNamed, want) => {
  expect(labels(sessions, firstNamed)).toEqual(want);
});
