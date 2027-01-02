import { expect, test } from "bun:test";
import { risksOf } from "./risks.js";

const said = (command: string) => risksOf(command).map((r) => [r.does, ...r.to].join(" "));

test.each([
  ["mkdir -p /srv/a; cat > /srv/a/gen.ts <<'EOF'\nx\nEOF", ["Overwrites /srv/a/gen.ts"]],
  ["echo x >> /tmp/log", []],
  ["bun test 2>/dev/null >/dev/null", []],
  ["bun test > /tmp/out.log 2>&1", []],
  ["cat > /tmp/a.ts; cat > /private/tmp/b.ts; cat > /srv/c.ts", ["Overwrites /srv/c.ts"]],
  ["cat x > /tmp/../etc/hosts", ["Overwrites /tmp/../etc/hosts"]],
  ["rm -rf /tmp/a", ["Deletes /tmp/a"]],
  [`cat > "/srv/my file"`, ["Overwrites /srv/my file"]],
  [`rm -rf ./build "old dir"; touch x`, ["Deletes ./build old dir"]],
  ["rm -f a && rm -rf b a", ["Deletes a b"]],
  ["rm notes.md", []],
  ["git clean -fd", ["Deletes files that git doesn’t have"]],
  ["git push --force", ["Changes what is on GitHub"]],
  ["git add x && git reset --hard", ["Can throw away changes that aren’t committed"]],
  ["chmod -R 755 /srv/app", ["Changes who can use /srv/app"]],
  ["sudo rm -rf /srv", ["Deletes /srv", "Can change the whole computer"]],
  ["git status", []],
])("what %s can break", (command, words) => {
  expect(said(command)).toEqual(words);
});
