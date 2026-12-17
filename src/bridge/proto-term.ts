// PROTOTYPE — throwaway (prototype/report-view). The lab Claude's screen (scripts/lab.sh,
// tmux -L c0lab) as HTML, for portkey's "New · terminal" view. The lab window is kept at
// PROTO_TERM_COLS × 2000 so Claude Code draws the whole conversation at phone-readable width.
import { $ } from "bun";
import { readEvents } from "../core/hook-events";

const COLS = 48;
const ROWS = 2000;
const PAL = ["#000", "#c33", "#3c3", "#cc3", "#36c", "#c3c", "#3cc", "#ccc", "#666", "#f66", "#6f6", "#ff6", "#69f", "#f6f", "#6ff", "#fff"];
function c256(n: number): string {
  if (n < 16) return PAL[n];
  if (n >= 232) { const v = 8 + (n - 232) * 10; return `rgb(${v},${v},${v})`; }
  n -= 16;
  const s = [0, 95, 135, 175, 215, 255];
  return `rgb(${s[Math.floor(n / 36)]},${s[Math.floor(n / 6) % 6]},${s[n % 6]})`;
}
const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function lineHtml(line: string): string {
  let st: Record<string, string> = {};
  let out = "";
  const parts = line.split(/\x1b\[([0-9;]*)m/);
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 0) {
      if (!parts[i]) continue;
      const css = Object.entries(st).map(([k, v]) => `${k}:${v}`).join(";");
      out += css ? `<span style="${css}">${esc(parts[i])}</span>` : esc(parts[i]);
      continue;
    }
    const a = (parts[i] || "0").split(";").map(Number);
    for (let k = 0; k < a.length; k++) {
      const n = a[k];
      if (n === 0) st = {};
      else if (n === 1) st["font-weight"] = "700";
      else if (n === 2) st["opacity"] = "0.6";
      else if (n === 3) st["font-style"] = "italic";
      else if (n === 4) st["text-decoration"] = "underline";
      else if (n === 22) { delete st["font-weight"]; delete st["opacity"]; }
      else if (n === 23) delete st["font-style"];
      else if (n === 24) delete st["text-decoration"];
      else if (n === 39) delete st["color"];
      else if (n === 49) delete st["background"];
      else if (n >= 30 && n <= 37) st["color"] = PAL[n - 30];
      else if (n >= 90 && n <= 97) st["color"] = PAL[n - 82];
      else if (n >= 40 && n <= 47) st["background"] = PAL[n - 40];
      else if (n >= 100 && n <= 107) st["background"] = PAL[n - 92];
      else if ((n === 38 || n === 48) && a[k + 1] === 5) { st[n === 38 ? "color" : "background"] = c256(a[k + 2]); k += 2; }
      else if ((n === 38 || n === 48) && a[k + 1] === 2) { st[n === 38 ? "color" : "background"] = `rgb(${a[k + 2]},${a[k + 3]},${a[k + 4]})`; k += 4; }
    }
  }
  return out;
}

export async function protoTerm(): Promise<{ sessionId: string; cols: number; html: string }> {
  try {
    const dir = `${process.env.CLAUDE0_HOME}/.config/claude0/panes`;
    const files = await Array.fromAsync(new Bun.Glob("*").scan(dir));
    const sessionId = files.length ? (await Bun.file(`${dir}/${files[0]}`).text()).trim().split(/\s/)[0] : "";
    const size = (await $`tmux -L c0lab display -p -t lab ${"#{window_width}x#{window_height}"}`.text()).trim();
    if (size !== `${COLS}x${ROWS}`) {
      await $`tmux -L c0lab resize-window -t lab -x ${COLS} -y ${ROWS}`;
      await Bun.sleep(1500);
    }
    const lines = (await $`tmux -L c0lab capture-pane -e -p -t lab`.text()).split("\n");
    const blank = (l: string) => !l.replace(/\x1b\[[0-9;]*m/g, "").trim();
    let a = 0, b = lines.length;
    while (a < b && blank(lines[a])) a++;
    while (b > a && blank(lines[b - 1])) b--;
    // The TUI pins its input box to the window's bottom row: collapse the blank stretch above it.
    const kept = lines.slice(a, b).filter((l, i, all) => !(blank(l) && i > 0 && blank(all[i - 1])));
    return { sessionId, cols: COLS, html: kept.map(lineHtml).join("\n") };
  } catch {
    return { sessionId: "", cols: COLS, html: "" };
  }
}

// PROTOTYPE: the stretches a session spent waiting on the user, from the claude0 hook
// event log — a question or plan approval (PreToolUse → PostToolUse of that call) and a
// permission prompt (the Notification → the next tool completion, stop or prompt). Epoch
// ms; `to` null while still waiting. Portkey subtracts these from "Worked".
const USER_TOOLS = new Set(["AskUserQuestion", "ExitPlanMode"]);
export function protoWaits(sessionId: string): { from: number; to: number | null }[] {
  try {
    const events = readEvents(sessionId) as unknown as Record<string, unknown>[];
    const out: { from: number; to: number | null }[] = [];
    const ms = (e: Record<string, unknown>) => Number(e.logged_at) * 1000;
    events.forEach((e, i) => {
      const name = e.hook_event_name;
      if (name === "PreToolUse" && USER_TOOLS.has(String(e.tool_name))) {
        const end = events.slice(i + 1).find((x) => (x.hook_event_name === "PostToolUse" || x.hook_event_name === "PostToolUseFailure") && x.tool_use_id === e.tool_use_id);
        out.push({ from: ms(e), to: end ? ms(end) : null });
      } else if (name === "Notification" && e.notification_type === "permission_prompt") {
        const end = events.slice(i + 1).find((x) => ["PostToolUse", "PostToolUseFailure", "Stop", "UserPromptSubmit"].includes(String(x.hook_event_name)));
        out.push({ from: ms(e), to: end ? ms(end) : null });
      }
    });
    return out;
  } catch {
    return [];
  }
}
