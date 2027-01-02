/**
 * A session's model, effort and context window: read from its screen, and switched (docs/model-effort-switcher.md).
 */
import { isModelSwitchConfirm, parseDialog } from "./dialogs";
import { contextWindowSize, newestStep } from "./hook-events";
import { inputBox } from "./input-box";
import { buildSendPlan, captureAfter, clearForInput, runSendStep } from "./input-keys";
import { resolveSessionPane } from "./pane-session";
import { capturePane, sendKey } from "./tmux";
import { CURRENT_OPUS } from "../shared/models.js";
import type { ActionReply, EffortArg, ModelArg, PaneStatusline, SendResult } from "../types";

// Aliases only, never a versioned id: Claude saves the arg verbatim as the new-session default, so
// an id would pin every future session to that version. `opus[1m]`, not bare `opus`: the picker's
// "Opus" selects it, and bare `opus` is a different model id.
const MODEL_ARGS = ["opus[1m]", "fable", "sonnet", "haiku"] as const satisfies readonly ModelArg[];
const EFFORT_ARGS = ["low", "medium", "high", "xhigh", "max", "ultracode"] as const satisfies readonly EffortArg[];
// Compile-time checks, not dead code: an arg type member left out above fails here.
const _MODEL_ARGS_COMPLETE: Exclude<ModelArg, (typeof MODEL_ARGS)[number]> extends never ? true : false = true;
const _EFFORT_ARGS_COMPLETE: Exclude<EffortArg, (typeof EFFORT_ARGS)[number]> extends never ? true : false = true;
export const isModelArg = (v: string): v is ModelArg => MODEL_ARGS.some((a) => a === v);
export const isEffortArg = (v: string): v is EffortArg => EFFORT_ARGS.some((a) => a === v);

const MODEL_FAMILIES: Array<[RegExp, string]> = [
  [/sonnet/i, "sonnet"],
  [/haiku/i, "haiku"],
  [/fable/i, "fable"],
];

// Preceded by start/space/"(" so a branch like `feat/high` never reads as an effort.
const EFFORT_TAIL = new RegExp(`(?:^|[\\s(])(${EFFORT_ARGS.join("|")})\\)?$`);

/**
 * The model (as an arg key) and effort of a rendered statusline
 * (`tokens • branch • model (<effort>)`). Scans the segments rather than a fixed index, since a
 * model without reasoning effort has none. The effort is a segment's final word, bare or
 * parenthesized. A foreign statusline yields `{}`. Claude ends a line wider than the pane in "…",
 * so its last segment can be half a name and is skipped.
 *
 * The current Opus always maps to the menu's `opus[1m]`: plain `opus` also runs with a 1M window
 * (Claude Code 2.1.288) but renders without the "(1M context)" suffix. Any other Opus becomes its
 * full id, so an older model never marks the current row.
 */
export function parseStatusline(line: string): Pick<PaneStatusline, "model" | "effort"> {
  const out: Pick<PaneStatusline, "model" | "effort"> = {};
  const segments = line.split("•");
  if (/…\s*$/.test(line)) segments.pop();
  for (const raw of segments) {
    const seg = raw.trim();
    const effort = seg.match(EFFORT_TAIL)?.[1];
    if (effort) out.effort = effort; // effort trails the line — last match wins
    if (!out.model) {
      if (/opus/i.test(seg)) {
        const ver = seg.match(/opus\s+(\d+(?:\.\d+)?)/i)?.[1];
        if (!ver || ver === CURRENT_OPUS) out.model = "opus[1m]";
        else out.model = `claude-opus-${ver.replace(".", "-")}${/1m/i.test(seg) ? "[1m]" : ""}`;
      } else {
        const fam = MODEL_FAMILIES.find(([re]) => re.test(seg));
        if (fam) out.model = fam[1];
      }
    }
  }
  return out;
}

/**
 * What Claude's newest step ran on, for a statusline that doesn't show it: cut off in a narrow pane,
 * or another than claude0 knows. One step late after a switch, so the statusline wins.
 */
export function stepModelEffort(sessionId: string): Pick<PaneStatusline, "model" | "effort"> {
  const step = newestStep(sessionId);
  const effort = step?.effort?.level;
  // "claude-opus-5-6" as the statusline names it; a date or "[1m]" after the version is dropped.
  const name =
    typeof step?.model === "string"
      ? step.model.replace(
          /^claude-(\w+)-(\d+)(?:-(\d{1,2})(?!\d))?.*$/,
          (_, family, major, minor) => `${family} ${major}${minor ? `.${minor}` : ""}`,
        )
      : "";
  const { model } = parseStatusline(name);
  return { ...(model && { model }), ...(typeof effort === "string" && isEffortArg(effort) && { effort }) };
}

/**
 * The user's custom statusline is in no file, so it is read off the pane: found by its `X/Y (Z%)`
 * token fragment, and the permission mode by its ⏵⏵/⏸ marker.
 */
export async function readPaneStatusline(paneId: string, capture?: string): Promise<PaneStatusline> {
  const cap = capture ?? (await capturePane(paneId));
  const tail = cap
    .split("\n")
    .map((l) => l.trimEnd())
    .slice(-12);
  const res: PaneStatusline = {};
  for (let i = tail.length - 1; i >= 0; i--) {
    const l = tail[i]!.trim();
    if (!res.mode && /(⏵⏵|⏸|⏵).*(mode|accept edits|permissions)/i.test(l)) {
      res.mode = l
        .replace(/\s*\(shift\+tab[^)]*\)/i, "")
        .replace(/\s*·.*$/, "")
        .trim();
    }
    if (!res.statusline && /\d[\d.]*[km]?\s*\/\s*\d[\d.]*[km]?\s*\(\d+%\)/i.test(l)) {
      res.statusline = l;
    }
  }
  if (res.statusline) Object.assign(res, parseStatusline(res.statusline));
  return res;
}

/**
 * In tokens: Claude Code's own figure from its newest tool or Stop event, else the `/<size> (N%)`
 * of a statusline that renders one. The event can lack it or be missing (no tool call yet, or its
 * log was reaped). Undefined when neither has it.
 */
export function contextWindow(sessionId: string, statusline: string | undefined): number | undefined {
  const hooked = contextWindowSize(sessionId);
  if (hooked) return hooked;
  const m = statusline && /\/\s*([\d.]+)\s*([km])?\s*\(\d+%\)/i.exec(statusline);
  if (!m) return undefined;
  const size = Number(m[1]) * (m[2] ? (m[2].toLowerCase() === "m" ? 1e6 : 1e3) : 1);
  return size > 0 ? size : undefined;
}

// Ultracode is a switch beside the effort level, not one of them (2.1.358).
const CONFIRMATION = /(?:Set (?:model|effort level) to|Ultracode on) .+/;

/**
 * Joins wrapped rows: a continuation sits under the `⎿`'s text, 5 columns in. The right-aligned
 * effort indicator (`◐ medium · /effort`) right under it is not one.
 */
function extractConfirmation(capture: string): string | null {
  const lines = capture.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i]!.match(CONFIRMATION);
    if (!m) continue;
    let text = m[0];
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j]!;
      if (!next.trim()) break;
      if (/^\s*[❯⎿│•·>]/.test(next)) break;
      if (!/^ {5}\S/.test(next)) break;
      text += " " + next.trim();
    }
    return text.replace(/\s+/g, " ").trim();
  }
  return null;
}

/**
 * Returns Claude's own confirmation line, because the scope is Claude's to decide: a saved default
 * for model and normal effort, session-only for `ultracode`. Claude runs both commands at once even
 * mid-turn, and they apply from its next API call.
 */
export async function setSessionModelEffort(
  sessionId: string,
  kind: "model",
  value: ModelArg,
): Promise<SendResult & Pick<ActionReply, "line" | "dialog">>;
export async function setSessionModelEffort(
  sessionId: string,
  kind: "effort",
  value: EffortArg,
): Promise<SendResult & Pick<ActionReply, "line" | "dialog">>;
export async function setSessionModelEffort(
  sessionId: string,
  kind: "model" | "effort",
  value: ModelArg | EffortArg,
): Promise<SendResult & Pick<ActionReply, "line" | "dialog">> {
  const paneId = await resolveSessionPane(sessionId);
  if (!paneId) return { ok: false, reason: "no-pane" };
  const input = await clearForInput(paneId);
  if (!input.ok) return input;
  const command = `/${kind} ${value}`;
  const staleToast = toastConfirmation(await capturePane(paneId));
  for (const step of buildSendPlan(command, [])) {
    const failed = await runSendStep(paneId, step);
    if (failed) return { ok: false, reason: failed };
  }
  return awaitModelEffortConfirmation(paneId, kind, command, staleToast);
}

async function awaitModelEffortConfirmation(
  paneId: string,
  kind: "model" | "effort",
  command: string,
  staleToast: string | null,
): Promise<SendResult & Pick<ActionReply, "line" | "dialog">> {
  let accepted = false;
  for (let i = 0; i < 12; i++) {
    const capture = await captureAfter(paneId, 200);
    const dialog = parseDialog(capture);
    if (dialog) {
      // A switch on a warm cache asks "Switch model?" first. The choice in Portkey already was one, and
      // its menu states the cost. Any other dialog goes to Portkey's dialog card.
      if (kind !== "model" || !isModelSwitchConfirm(dialog)) return { ok: true, dialog: true };
      if (!accepted) await sendKey(paneId, "Enter");
      accepted = true;
      continue;
    }
    const line = commandConfirmation(capture, command, staleToast);
    if (line) return { ok: true, line };
  }
  return { ok: false, reason: "no-confirm" };
}

/**
 * An earlier switch's confirmation can still be on screen. At the prompt the line prints under the
 * command's echo, which must be the newest echo. Mid-turn nothing is echoed and the line is a toast
 * above the input box that lingers ~7s, so it counts only if it isn't `staleToast`, the one already
 * up when the command was typed.
 */
export function commandConfirmation(capture: string, command: string, staleToast: string | null = null): string | null {
  const lines = capture.split("\n");
  const box = inputBox(lines);
  // Stop above the toast slot (the row over the box's top rule).
  const end = box ? box.row - 2 : lines.length;
  for (let i = end - 1; i >= 0; i--) {
    if (!lines[i]!.startsWith("❯ ")) continue;
    if (lines[i]!.trimEnd() === `❯ ${command}`) return extractConfirmation(lines.slice(i + 1, end).join("\n"));
    break;
  }
  const toast = toastConfirmation(capture);
  return toast === staleToast ? null : toast;
}

/** The mid-turn toast, in the row right above the input box's top rule. */
function toastConfirmation(capture: string): string | null {
  const lines = capture.split("\n");
  const box = inputBox(lines);
  const row = box && box.row >= 2 ? lines[box.row - 2]! : "";
  return /^\s/.test(row) ? (row.match(CONFIRMATION)?.[0].trimEnd() ?? null) : null;
}
