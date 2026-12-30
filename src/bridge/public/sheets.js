// What the session menu (session-menu.js) offers to snooze and to run.
import { MODEL_OPTS } from "/models.js";

// The server validates the same list and computes the wake: hours exact, days at 8AM local.
/** @type {[import("../../types").WakePreset, string][]} */
export const SNOOZE_PRESETS = [
  ["1h", "1h"],
  ["4h", "4h"],
  ["tomorrow", "tmrw"],
  ["3d", "3d"],
  ["7d", "7d"],
];

/** @type {{ key: import("../../types").EffortArg, label: string }[]} */
export const EFFORT_OPTS = [
  { key: "low", label: "Low" },
  { key: "medium", label: "Med" },
  { key: "high", label: "High" },
  { key: "xhigh", label: "xHigh" },
  { key: "max", label: "Max" },
  { key: "ultracode", label: "Ultra" },
];

// A session left on an older Opus has its full id as the arg key, which is no option, so it
// reads as its version. What the statusline didn't show is left out.
/** @param {import("../../types").TranscriptPayload | null} t */
export function configLabel(t) {
  const m = t && t.model;
  const mo = MODEL_OPTS.find((o) => o.key === m);
  const ver = typeof m === "string" ? m.match(/^claude-opus-(\d+)(?:-(\d+))?/) : null;
  const model = mo ? mo.label : ver ? `Opus ${ver[1]}${ver[2] ? `.${ver[2]}` : ""}` : "";
  const eo = EFFORT_OPTS.find((o) => o.key === (t && t.effort));
  return [model, eo?.label].filter(Boolean).join(" · ");
}
