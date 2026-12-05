// PROTOTYPE (branch prototype/wait-states) — not production. Fixtures-mode network
// simulator so the phone's wait states run through the real client code paths:
//   ok   — normal
//   slow — every request (shell assets included) waits `slowMs` before it is handled
//   down — every request is held until the mode leaves `down`, then handled late (the
//          phone has long since timed out, as on a dead Tailscale tunnel); stream frames
//          are held too and arrive in one burst on recovery, like buffered TCP.
// `/__proto/*` bypasses all of it so the control bar keeps working while "down".
// Sends echo into the fixture thread `echoMs` after the bridge accepts them, so a send's
// pending → delivered → landed sequence plays out.

export type NetMode = "ok" | "slow" | "down";

const state = { mode: "ok" as NetMode, slowMs: 4000, echoMs: 1500, since: Date.now() };
let wake: (() => void)[] = [];

export function netState() {
  return { ...state };
}

export function setNet(next: { mode?: NetMode; slowMs?: number; echoMs?: number }): void {
  if (next.mode && next.mode !== state.mode) {
    state.mode = next.mode;
    state.since = Date.now();
  }
  if (typeof next.slowMs === "number") state.slowMs = next.slowMs;
  if (typeof next.echoMs === "number") state.echoMs = next.echoMs;
  if (state.mode !== "down") {
    const w = wake;
    wake = [];
    for (const f of w) f();
  }
}

/** Resolves when this request may be handled under the current mode. */
export async function gate(path: string): Promise<void> {
  if (path.startsWith("/__proto")) return;
  if (state.mode === "slow") await Bun.sleep(state.slowMs);
  while (state.mode === "down") await new Promise<void>((r) => wake.push(r));
}

export const streamHeld = () => state.mode === "down";

// Sent texts that have landed in the fixture thread, per session.
const echoed = new Map<string, { role: "user"; at: string; content: { type: "text"; text: string }[] }[]>();

export function resetEchoes(): void {
  echoed.clear();
}

export function echoTurns(sessionId: string) {
  return echoed.get(sessionId) ?? [];
}

export function scheduleEcho(sessionId: string, text: string, push: () => void): void {
  setTimeout(() => {
    const list = echoed.get(sessionId) ?? [];
    list.push({ role: "user", at: new Date().toISOString(), content: [{ type: "text", text: text.trim() }] });
    echoed.set(sessionId, list);
    push();
  }, state.echoMs);
}
