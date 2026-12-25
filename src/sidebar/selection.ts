import type { Sidebar, WinState } from "./state";

export function seedSelection(sb: Sidebar, win: WinState): void {
  const from = sb.sessions.find((s) => s.real?.paneId === win.activePaneId);
  win.seededId = null;
  if (from && win.visible.some((v) => v.id === from.id)) win.selectedId = win.seededId = from.id;
  else if (!win.visible.some((v) => v.id === win.selectedId)) win.selectedId = win.visible[0]?.id ?? null;
}

export function move(win: WinState, delta: number): void {
  if (!win.visible.length) return;
  const i = win.visible.findIndex((v) => v.id === win.selectedId);
  const next = Math.min(win.visible.length - 1, Math.max(0, (i === -1 ? 0 : i) + delta));
  win.selectedId = win.visible[next]!.id;
}

// K goes to this section's first row, or the previous section's if already there.
export function jumpSection(win: WinState, dir: 1 | -1): void {
  const visible = win.visible;
  if (!visible.length) return;
  const i = Math.max(
    0,
    visible.findIndex((v) => v.id === win.selectedId),
  );
  const sec = visible[i]!.section;
  if (dir === 1) {
    const next = visible.findIndex((v, j) => j > i && v.section !== sec);
    if (next !== -1) win.selectedId = visible[next]!.id;
  } else {
    const first = visible.findIndex((v) => v.section === sec);
    if (i > first) win.selectedId = visible[first]!.id;
    else if (first > 0) {
      const prevSec = visible[first - 1]!.section;
      win.selectedId = visible[visible.findIndex((v) => v.section === prevSec)]!.id;
    }
  }
}

export function nextSelectionAfterVerb(win: WinState, id: string): string | null {
  const i = win.visible.findIndex((v) => v.id === id);
  if (i === -1) return win.visible[0]?.id ?? null;
  return win.visible[i + 1]?.id ?? win.visible[i - 1]?.id ?? null;
}
