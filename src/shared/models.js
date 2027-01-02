/**
 * Also decides which statusline model counts as the current Opus (`parseStatusline`,
 * core/model-effort.ts). A new version of a model changes this file alone; a new alias is also a
 * `ModelArg` (types.ts).
 */
export const CURRENT_OPUS = "5.6";

// Always an alias, never a versioned model id: Claude saves the argument as the default for new
// sessions, so a version would pin every future session to it. An older version is chosen in
// Claude's own picker.
// `/model default` is left out: it runs the current Opus too.
/** @type {{ key: import("../types").ModelArg, label: string }[]} */
export const MODEL_OPTS = [
  { key: "opus[1m]", label: `Opus ${CURRENT_OPUS}` },
  { key: "fable", label: "Fable 5.2" },
  { key: "sonnet", label: "Sonnet 5.6" },
  { key: "haiku", label: "Haiku 5.5" },
];
