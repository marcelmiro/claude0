/**
 * The models a session can switch to: portkey's menu (served as `/models.js`), and the version the
 * bridge's statusline reader takes for the current Opus (`parseStatusline`, core/session-api.ts).
 * A new version of a model changes this file alone; a new alias is also a `ModelArg` (types.ts).
 */
export const CURRENT_OPUS = "5.6";

// Every option is an alias, never a versioned model id. Claude saves the arg verbatim as the
// new-session default, so a row like `claude-opus-5[1m]` pinned EVERY future session to the
// previous Opus from one tap; the aliases keep tracking the current version. Reaching an
// older version stays Claude's own picker, at the desk.
/** @type {{ key: import("../types").ModelArg, label: string, sub: string }[]} */
export const MODEL_OPTS = [
  { key: "default", label: "Default", sub: `recommended · Opus ${CURRENT_OPUS} 1M` },
  { key: "opus[1m]", label: "Opus", sub: `Opus ${CURRENT_OPUS} · 1M context` },
  { key: "fable", label: "Fable", sub: "Fable 5.2" },
  { key: "sonnet", label: "Sonnet", sub: "Sonnet 5.6" },
  { key: "haiku", label: "Haiku", sub: "Haiku 5.5" },
];
