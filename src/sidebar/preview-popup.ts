/** Opening the preview popup from a row or a search hit, and following it (docs/preview.md). */
import { mkdirSync } from "node:fs";
import { PATHS, writeAtomic } from "../core/config";
import { traceCatch } from "../core/debug";
import { mostActive, tmuxRows } from "../core/tmux-rows";
import { popupGeometry, previewPath, type PreviewFile } from "../preview/viewer";
import { errorText } from "../shared/error-text.js";
import { C } from "./ansi";
import type { SearchMode } from "./modes";
import type { SearchHit } from "./search-protocol";
import { openSession } from "./navigate";
import { paint, showFlash } from "./paint";
import type { Sidebar, WinState } from "./state";

// display-popup blocks until the popup closes, so it's spawned and never awaited (and not via
// Bun.$, which never starts unless awaited).
async function openPreview(sb: Sidebar, win: WinState, file: PreviewFile): Promise<void> {
  try {
    mkdirSync(`${PATHS.dir}/preview`, { recursive: true });
    writeAtomic(previewPath(win.windowId), JSON.stringify(file));
    const clients = await tmuxRows(
      ["list-clients"],
      ["client_name", "client_activity", "window_id", "client_width", "client_height", "status", "status-position"],
    );
    const c = mostActive(clients.filter((client) => client.window_id === win.windowId));
    if (!c) throw new Error("no client on this window");
    const status = c.status;
    const statusLines = status === "off" ? 0 : status === "on" ? 1 : Number(status) || 1;
    const geometry = popupGeometry({
      sidebar: win.width,
      width: Number(c.client_width),
      height: Number(c.client_height),
      statusLines,
      statusTop: c["status-position"] === "top",
    });
    const cmd = `${process.execPath} ${process.argv[1]} preview ${win.windowId}`;
    Bun.spawn(["tmux", "display-popup", "-c", c.client_name, "-b", "rounded", "-S", `fg=${C.dim}`, ...geometry, "-E", cmd], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    console.error(`[sidebar] preview window=${win.windowId} items=${file.ids.length} index=${file.index}`);
  } catch (e) {
    traceCatch(e);
    console.error(`[sidebar] preview failed: ${errorText(e)}`);
    showFlash(win, "preview failed");
    paint(sb, win);
  }
}

/** The words as the conversation has them: a query's typo or half-typed word isn't in it to find. */
function findFor(h: SearchHit): string {
  const { text, hits } = h.match?.passage ?? { text: "", hits: [] };
  return [...new Set(hits.map(([from, to]) => text.slice(from, to).toLowerCase()))].join(" ");
}

export function previewSearch(sb: Sidebar, win: WinState, search: SearchMode): Promise<void> {
  win.previewed = search.hits;
  const ids = search.hits.map((h) => h.sessionId);
  const index = Math.min(search.cursor, ids.length - 1);
  // docs/search.md § What was opened
  console.error(
    `search-open: ${JSON.stringify({ surface: "sidebar", q: search.query, rank: index + 1, total: search.total, id: ids[index] })}`,
  );
  return openPreview(sb, win, { ids, index, finds: search.hits.map(findFor) });
}

// Reopening a parked or recent row is b / e, not Enter (ADR 35).
export function previewInbox(sb: Sidebar, win: WinState, id: string): Promise<void> {
  const rows = win.visible.filter((v) => v.section === "parked" || v.section === "done");
  const ids = rows.map((v) => v.id);
  return openPreview(sb, win, { ids, index: Math.max(0, ids.indexOf(id)), finds: [] });
}

/** The popup shows another session: the selector follows it. */
export function previewCursor(sb: Sidebar, windowId: string, id: string): void {
  const win = sb.wins.get(windowId);
  if (!win) return;
  if (win.open?.kind === "search") {
    const i = win.open.hits.findIndex((h) => h.sessionId === id);
    if (i !== -1) win.open.cursor = i;
  } else win.selectedId = id;
  paint(sb, win);
}

export async function previewOpen(sb: Sidebar, windowId: string, id: string): Promise<void> {
  const win = sb.wins.get(windowId);
  if (!win) return;
  await openSession(sb, win, id, win.previewed.find((h) => h.sessionId === id)?.projectPath);
}
