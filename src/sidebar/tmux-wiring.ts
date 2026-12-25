/** The sidebar's keys and hooks in the tmux server (docs/inbox.md, "Chassis"). */
import { configCache, parseTmuxKey, PATHS, tmuxKeys, writeAtomic } from "../core/config";
import { traceCatch } from "../core/debug";
import { isRecord, parseJson, str } from "../core/parse";
import { SIDEBAR_STUB_MARK } from "../core/tmux";
import { COLS } from "./state";

/** `sidebar-keys.json`: the sidebar keys last bound, so a changed key's old binding is unbound. */
interface SidebarKeysMarker {
  focus: string;
  toggle: string;
}

// Installed periodically and idempotently: tmux server state dies with the server, and the daemon
// outlives it.
export async function installTmuxWiring(): Promise<void> {
  const ctl = (cmd: string) => `${process.execPath} ${process.argv[1]} sidebar-ctl ${cmd} '#{pane_id}'`;
  // The previous binds are remembered on disk so a config change unbinds them: rebinding alone
  // would leave the old key live until the tmux server restarts.
  const keys = tmuxKeys(configCache());
  const bindArgs = (spec: string) => {
    const parsed = parseTmuxKey(spec);
    return parsed.table === "root" ? ["-n", parsed.key] : [parsed.key];
  };
  const marker = `${PATHS.dir}/sidebar-keys.json`;
  try {
    let previous: Partial<SidebarKeysMarker> = {};
    try {
      const v = parseJson(await Bun.file(marker).text());
      if (isRecord(v)) previous = { focus: str(v.focus), toggle: str(v.toggle) };
    } catch (err) {
      traceCatch(err);
    }
    for (const [prev, current] of [
      [previous.focus, keys.sidebarFocus],
      [previous.toggle, keys.sidebarToggle],
    ] as const) {
      if (prev && prev !== current) await Bun.$`tmux unbind-key ${bindArgs(prev)}`.quiet().nothrow();
    }
    await Bun.$`tmux bind-key ${bindArgs(keys.sidebarFocus)} run-shell ${ctl("focus")}`.quiet();
    await Bun.$`tmux bind-key ${bindArgs(keys.sidebarToggle)} run-shell ${ctl("toggle")}`.quiet();
    if (previous.focus !== keys.sidebarFocus || previous.toggle !== keys.sidebarToggle) {
      writeAtomic(marker, JSON.stringify({ focus: keys.sidebarFocus, toggle: keys.sidebarToggle } satisfies SidebarKeysMarker));
    }
    // Cycling windows never lands you inside a sidebar: bounce to the pane right of it.
    await Bun.$`tmux set-hook -g after-select-window ${`if -F "#{&&:#{m:*${SIDEBAR_STUB_MARK}*,#{pane_start_command}},#{e|>:#{window_panes},1}}" "select-pane -t '{right-of}'"`}`.quiet();
    // A window resize splits the delta across panes, so restore the sidebar's width in-server (ms)
    // rather than on the next tick (≤1s). '{left}' must stay quoted: bare, tmux parses it as a
    // block. Not when zoomed: resize-pane unzooms.
    await Bun.$`tmux set-hook -g window-resized ${`if -F "#{&&:#{?window_zoomed_flag,,1},#{P:#{?#{&&:#{==:#{pane_left},0},#{m:*${SIDEBAR_STUB_MARK}*,#{pane_start_command}}},1,}}}" "resize-pane -t '{left}' -x ${COLS}"`}`.quiet();
    // Copy mode on a sidebar is only ever accidental, and it freezes the frame and hijacks j/k, so
    // eject at once. after-copy-mode, not pane-mode-changed, which doesn't fire on mode enter
    // (tmux 3.7b). No -t on the cancel: if-shell format-expands only its condition, and the hook
    // context already targets the pane.
    await Bun.$`tmux set-hook -g after-copy-mode ${`if -F "#{&&:#{m:*${SIDEBAR_STUB_MARK}*,#{pane_start_command}},#{pane_in_mode}}" "send-keys -X cancel"`}`.quiet();
  } catch (err) {
    traceCatch(err);
  }
}
