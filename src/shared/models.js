/**
 * Also decides which statusline model counts as the current Opus (`parseStatusline`,
 * core/model-effort.ts). A new version of a model changes this file alone; a new alias is also a
 * `ModelArg` (types.ts).
 */
export const CURRENT_OPUS = "5.6";

// Always an alias, never a versioned model id: Claude saves the argument as the default for new
// sessions, so a version would pin every future session to it. An older version is chosen in
// Claude's own picker.
/** @type {{ key: import("../types").ModelArg, label: string, sub: string }[]} */
export const MODEL_OPTS = [
  { key: "default", label: "Default", sub: `recommended · Opus ${CURRENT_OPUS} 1M` },
  { key: "opus[1m]", label: "Opus", sub: `Opus ${CURRENT_OPUS} · 1M context` },
  { key: "fable", label: "Fable", sub: "Fable 5.2" },
  { key: "sonnet", label: "Sonnet", sub: "Sonnet 5.6" },
  { key: "haiku", label: "Haiku", sub: "Haiku 5.5" },
];
