/**
 * The sidebar renderer (docs/inbox.md, "Chassis"). One process paints every window's sidebar pane by
 * writing ANSI to the pane's tty; the panes are shell stubs (`STUB_CMD`) that relay stdin back over
 * a unix socket.
 *
 * Writing a pane's pty slave is pane output. DECSET 1004/1006 written to the tty give focus and SGR
 * mouse through the same relay. A respawned pane gets a new tty (EPERM/ENOENT on the old one:
 * re-resolve and repaint).
 */
import { statSync } from "node:fs";
import { PATHS } from "../core/config";
import { traceCatch } from "../core/debug";
import { overlayAttention } from "../core/inbox-model";
import { InboxStore } from "../core/inbox-store";
import { loadState } from "../core/state";
import { wakeLatch } from "../core/wake-latch";
import { listen } from "./ctl";
import { paintAll } from "./paint";
import { HIDDEN, newSidebar, reloadSessions, type Sidebar } from "./state";
import { installTmuxWiring } from "./tmux-wiring";
import { ensure, listAllPanes, prewarmHidden, respawnRelays, syncTopology } from "./topology";

const GLANCE_WHEEL_HOLD_MS = 10_000;

export function runSidebarRenderer(): void {
  console.error(`[sidebar] renderer starting (pid ${process.pid})`);
  const sb = newSidebar(new InboxStore());
  listen(sb);
  reloadSessions(sb);
  const tickWake = wakeLatch();
  // Self-scheduling, not setInterval: Bun's setInterval waits for an async callback's promise, so one
  // hung tmux call would freeze rendering forever. On a hang the watchdog logs the phase and goes on.
  void (async () => {
    while (true) {
      tickWake.clear(); // a commit from here on needs another tick
      try {
        await Promise.race([
          tick(sb),
          Bun.sleep(10_000).then(() => {
            throw new Error(`watchdog: tick hung in phase '${phase}'`);
          }),
        ]);
      } catch (e) {
        traceCatch(e);
        console.error("[sidebar] tick failed:", e);
      }
      await tickWake.wait(1000);
    }
  })();

  // Wake the tick, never paint here: only the tick re-reads topology, and a killed window's tty may
  // already belong to a new pane. Once per version, so a tick that fails before its reload (tmux
  // down) falls back to 1s instead of spinning. A state.json write wakes it too, so a read ⚡ leaves
  // the row with the window name.
  let wokeFor = -1;
  let stateMtime = 0;
  void (async () => {
    while (true) {
      await Bun.sleep(150);
      try {
        const dv = sb.store.dataVersion();
        if (sb.standing && dv !== sb.lastDataVersion && dv !== wokeFor) {
          wokeFor = dv;
          tickWake.wake();
        }
      } catch (err) {
        traceCatch(err);
      }
      try {
        const m = statSync(PATHS.state).mtimeMs;
        if (m !== stateMtime) {
          if (sb.standing && stateMtime) tickWake.wake();
          stateMtime = m;
        }
      } catch (err) {
        traceCatch(err);
      }
    }
  })();
}

let tickCount = 0;
let phase = "idle"; // named by the watchdog on a hang

async function tick(sb: Sidebar): Promise<void> {
  tickCount++;
  // Before the stand-down gate: M-s / M-S are the way back from hidden, so a hidden sidebar must
  // still get its bindings. Periodic because a tmux server restart wipes them while the daemon
  // lives on.
  phase = "wiring";
  if (tickCount === 1 || tickCount % 30 === 0) await installTmuxWiring();
  phase = "gate";
  const active = (await Bun.file(PATHS.sidebarAutostart).exists()) && !(await Bun.file(HIDDEN).exists());
  if (!active) {
    if (sb.standing) console.error("[sidebar] standing down (markers)");
    sb.standing = false;
    return;
  }
  const firstTick = !sb.standing;
  sb.standing = true;
  if (firstTick) console.error("[sidebar] standing up");
  phase = "relays";
  if (firstTick) await respawnRelays();
  // tmux reissues window and pane ids from zero after a server restart, so a stale `resumedWindows`
  // entry would name an unrelated window, and Enter would commit the user into it.
  phase = "epoch";
  try {
    const epoch = (await Bun.$`tmux display-message -p ${"#{start_time}"}`.quiet().text()).trim();
    if (sb.tmuxEpoch !== null && epoch !== sb.tmuxEpoch) {
      sb.resumedWindows.clear();
      sb.killedPanes.clear();
    }
    sb.tmuxEpoch = epoch;
  } catch (err) {
    traceCatch(err);
  }
  phase = "prewarm";
  await prewarmHidden(sb);
  phase = "ensure";
  await ensure(sb);
  phase = "topology";
  const panes = await listAllPanes();
  syncTopology(sb, panes);

  phase = "store";
  try {
    const dv = sb.store.dataVersion();
    if (dv !== sb.lastDataVersion) reloadSessions(sb);
  } catch (err) {
    traceCatch(err);
  }
  // From the monitor's own flag, so the row and the window name clear on the same tick, not one
  // discovery pass apart.
  phase = "attention";
  try {
    overlayAttention(sb.sessions, (await loadState()).sessions);
  } catch (err) {
    traceCatch(err);
  }
  // An unfocused wheel hold has no next key to end it.
  for (const win of sb.wins.values()) {
    if (win.scrollHold === "wheel" && !win.focused && Date.now() - win.wheelAt > GLANCE_WHEEL_HOLD_MS) win.scrollHold = null;
  }
  // paint diffs per line, so ticking every second is cheap
  phase = "paint";
  paintAll(sb);
  phase = "idle";
}
