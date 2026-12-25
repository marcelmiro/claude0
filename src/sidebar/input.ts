/**
 * Decodes raw stdin bytes into the events the sidebar and the preview popup bind; everything else is
 * dropped. Mouse arrives as SGR (1006) sequences, focus as DECSET 1004 reports.
 */

export type InputEvent =
  | { type: "key"; name: string; ch?: string; shift?: boolean; ctrl?: boolean }
  | { type: "click"; x: number; y: number }
  | { type: "wheel"; dir: 1 | -1 }
  | { type: "focus"; in: boolean };

export type Key = Omit<Extract<InputEvent, { type: "key" }>, "type">;

const CTRL_KEYS: Record<string, string> = {
  "\x04": "d",
  "\n": "j",
  "\x0b": "k",
  "\x15": "u",
  "\x17": "w",
};

// Legacy bytes can't tell Ctrl+Shift+J/K from ^J/^K, so they arrive only as extended keys: tmux
// `extended-keys on` plus the renderer's modifyOtherKeys request. Keyed by codepoint, shifted or not.
const CTRL_SHIFT_KEYS: Record<number, string> = { 74: "j", 106: "j", 75: "k", 107: "k" };
const CTRL_SHIFT = 6; // xterm modifier param: 1 + shift(1) + ctrl(4)

export function parseInput(data: string): InputEvent[] {
  const events: InputEvent[] = [];
  let i = 0;
  while (i < data.length) {
    const c = data[i]!;
    if (c === "\x1b") {
      if (data[i + 1] === "[") {
        // CSI — find the final byte (@ through ~)
        let j = i + 2;
        while (j < data.length && !/[@-~]/.test(data[j]!)) j++;
        const body = data.slice(i + 2, j);
        const final = data[j];
        i = j + 1;
        if (final === "I") events.push({ type: "focus", in: true });
        else if (final === "O") events.push({ type: "focus", in: false });
        // CSI 1;<mod>A: mod 2 is Shift (xterm encoding).
        else if (final === "A") events.push({ type: "key", name: "up", ...(body === "1;2" ? { shift: true } : {}) });
        else if (final === "B") events.push({ type: "key", name: "down", ...(body === "1;2" ? { shift: true } : {}) });
        else if (final === "~" && body === "5") events.push({ type: "key", name: "pageup" });
        else if (final === "~" && body === "6") events.push({ type: "key", name: "pagedown" });
        // extended keys: CSI <code>;<mod>u (tmux ≤3.4, csi-u format) or CSI 27;<mod>;<code>~ (3.5+ xterm format)
        else if (final === "u" || (final === "~" && body.startsWith("27;"))) {
          const p = body.split(";").map(Number);
          const [code, mod] = final === "u" ? [p[0], p[1]] : [p[2], p[1]];
          const name = code !== undefined ? CTRL_SHIFT_KEYS[code] : undefined;
          if (name && mod === CTRL_SHIFT) events.push({ type: "key", name, ctrl: true, shift: true });
        } else if ((final === "M" || final === "m") && body.startsWith("<")) {
          const [b, x, y] = body.slice(1).split(";").map(Number);
          if (b !== undefined && x !== undefined && y !== undefined) {
            if (b === 64) events.push({ type: "wheel", dir: -1 });
            else if (b === 65) events.push({ type: "wheel", dir: 1 });
            // button-0 press only — release/drag/motion are noise here
            else if ((b & 0b11000011) === 0 && final === "M") events.push({ type: "click", x, y });
          }
        }
        continue;
      }
      // Option+Backspace: ESC DEL, or ESC ^H from some terminals.
      if (data[i + 1] === "\x7f" || data[i + 1] === "\b") {
        events.push({ type: "key", name: "w", ctrl: true });
        i += 2;
        continue;
      }
      // lone ESC (or ESC + unknown follower): the escape key
      events.push({ type: "key", name: "escape" });
      i++;
      continue;
    }
    i++;
    // Enter is CR in a raw-mode tty; LF is ^J, a list move
    if (c === "\r") events.push({ type: "key", name: "enter" });
    else if (c === "\x7f" || c === "\b") events.push({ type: "key", name: "backspace" });
    else if (c === "\x03") events.push({ type: "key", name: "c", ctrl: true });
    // Named explicitly, not a blanket ctrl decode: handlers match bare names, so ^G must never
    // arrive as `g`.
    else if (CTRL_KEYS[c] !== undefined) events.push({ type: "key", name: CTRL_KEYS[c], ctrl: true });
    else if (c === "\t") events.push({ type: "key", name: "tab" });
    else if (c >= " " && c !== "\x7f") {
      const lower = c.toLowerCase();
      const isLetter = lower !== c.toUpperCase();
      events.push({
        type: "key",
        name: isLetter ? lower : c,
        ch: c,
        shift: isLetter && c !== lower,
      });
    }
  }
  return events;
}
