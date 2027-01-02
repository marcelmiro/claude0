// What a command can do that is hard to take back, and to what, for the card that asks about it.

/** @typedef {{ does: string, to: string[] }} Risk `to`: the paths it names, empty when it names none */

const WORD = /"([^"\n]*)"|'([^'\n]*)'|[^\s"']+/g;
/** The words of a command that aren't its flags. @param {string} [args] */
const paths = (args = "") => [...args.matchAll(WORD)].flatMap((m) => (/^-/.test(m[0]) ? [] : [m[1] ?? m[2] ?? m[0]]));

/** `does` with what follows it: the paths in the match's first group, else `else`. @type {{ find: RegExp, does: string, else: string }[]} */
const RISKS = [
  { find: /\b(?:rm\s+(?=-[a-z]*[rf])|rmdir\s)([^;&|<>\n]*)/g, does: "Deletes", else: "files" },
  { find: /\bgit\s+clean\b/g, does: "Deletes", else: "files that git doesn’t have" },
  { find: /\bgit\s+reset\b/g, does: "Can throw away", else: "changes that aren’t committed" },
  { find: /\bgit\s+push\b/g, does: "Changes", else: "what is on GitHub" },
  { find: /(?<!>)>\s*("\/[^"\n]*"|'\/[^'\n]*'|\/(?!dev\/null\b)[^\s;&|<>]+)/g, does: "Overwrites", else: "files" },
  { find: /\btruncate\s([^;&|<>\n]*)/g, does: "Overwrites", else: "files" },
  { find: /\b(?:chmod|chown)\s+-R\s([^;&|<>\n]*)/g, does: "Changes who can use", else: "these files" },
  { find: /\b(?:dd|mkfs)\b/g, does: "Overwrites", else: "a disk" },
  { find: /\bsudo\b/g, does: "Can change", else: "the whole computer" },
  { find: /\bkill(?:all)?\b/g, does: "Stops", else: "running programs" },
  { find: /\b(?:shutdown|reboot)\b|:\(\)\s*\{/g, does: "Takes down", else: "the computer" },
];

/** Written over all the time, and nobody misses it. @param {string} path */
const temporary = (path) => /^(\/private)?(\/var)?\/tmp\//.test(path) && !path.includes("..");

/** @param {string} command @returns {Risk[]} */
export function risksOf(command) {
  /** @type {Map<string, Set<string>>} */
  const found = new Map();
  for (const { find, does, else: what } of RISKS)
    for (const m of command.matchAll(find)) {
      let to = paths(m[1]);
      if (/^Changes who/.test(does)) to = to.slice(1); // the mode or the owner comes first
      if (does === "Overwrites" && to.length) {
        to = to.filter((path) => !temporary(path));
        if (!to.length) continue;
      }
      const said = found.get(to.length ? does : `${does} ${what}`) ?? new Set();
      for (const path of to) said.add(path);
      found.set(to.length ? does : `${does} ${what}`, said);
    }
  return [...found].map(([does, to]) => ({ does, to: [...to] }));
}
