// PROTOTYPE — throwaway (prototype/report-view). Captures how Claude Code itself draws the
// lab session (scripts/lab.sh), split per prompt, as HTML, into
// src/bridge/public/proto-term.json — portkey's prototype "Terminal" toggle shows it.
//   bun scripts/proto-term-capture.ts <cols> [sessionId] [label]
// The lab's live session: briefly resizes the lab window to <cols>×900 so the TUI draws the
// whole conversation. Any other lab session: resumes it read-only on a separate tmux server
// (-L c0term, no settings, so no claude0 hooks fire), captures, and kills it.
import { $ } from "bun";

const cols = Number(process.argv[2] || 60);
const OUT = `${import.meta.dir}/../src/bridge/public/proto-term.json`;
const paneFiles = await Array.fromAsync(new Bun.Glob("*").scan("/tmp/claude0-lab/home/.config/claude0/panes"));
const liveId = (await Bun.file(`/tmp/claude0-lab/home/.config/claude0/panes/${paneFiles[0]}`).text()).trim().split(/\s/)[0];
const sessionId = process.argv[3] || liveId;
const label = process.argv[4] || "";

let raw: string;
if (sessionId === liveId) {
  await $`tmux -L c0lab resize-window -t lab -x ${cols} -y 900`;
  await Bun.sleep(3000);
  raw = await $`tmux -L c0lab capture-pane -e -p -t lab`.text();
  await $`tmux -L c0lab resize-window -t lab -x 130 -y 42`;
} else {
  await $`tmux -L c0term -f /dev/null new-session -d -s t -x ${cols} -y 900 -c /tmp/claude0-lab/project ${`claude --setting-sources project,local --resume ${sessionId}`}`;
  raw = "";
  for (let i = 0; i < 40; i++) {
    await Bun.sleep(1000);
    raw = await $`tmux -L c0term capture-pane -e -p -t t`.text();
    if (/^─{10,}/m.test(raw.replace(/\x1b\[[0-9;]*m/g, "")) && raw.includes("❯ ")) break;
  }
  await Bun.sleep(2500);
  raw = await $`tmux -L c0term capture-pane -e -p -t t`.text();
  await $`tmux -L c0term kill-server`.nothrow();
}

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

const lines = raw.split("\n");
const plain = lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""));
// Prompt echoes start with "❯ "; the live input box's "❯" row is framed by rules — stop there.
const inputRow = plain.findLastIndex((l) => /^─{10,}/.test(l));
const end = inputRow > 0 ? plain.slice(0, inputRow).findLastIndex((l) => /^─{10,}/.test(l)) : plain.length;
const starts = plain.map((l, i) => (l.startsWith("❯ ") && i < end ? i : -1)).filter((i) => i >= 0);
const segs = starts.map((s, k) => {
  const stop = k + 1 < starts.length ? starts[k + 1] : end;
  let e = stop;
  while (e > s && !plain[e - 1].trim()) e--;
  return { prompt: plain[s].slice(2).trim(), html: lines.slice(s, e).map(lineHtml).join("\n") };
});

const all = (await Bun.file(OUT).exists()) ? await Bun.file(OUT).json() : {};
all[sessionId] = { cols, label, segs };
await Bun.write(OUT, JSON.stringify(all));
console.log(`${sessionId}: ${segs.length} prompts captured at ${cols} cols → ${OUT}`);
for (const s of segs) console.log(`  - ${s.prompt.slice(0, 70)}`);
