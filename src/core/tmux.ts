import type { PaneCoord, PaneInfo } from "../types.ts";
import { isPermissionPrompt, questionPickerVisible } from "./status";
import { retryOnDeadline } from "./deadline";
import { USER_SHELL, claudeCommand, shellQuote, type ClaudeLaunch } from "./launch-command";
import { clientActivityPresence } from "./presence";
import { traceCatch } from "./debug";
import { FIELD_SEP, mostActive, mostActiveClient, parseTmuxRows, tmuxFormat, tmuxRows } from "./tmux-rows";

export const SHELL_NAMES = ["zsh", "bash", "fish", "sh"];

/**
 * Where to open a new window: the most recently active client's session and its active window, as
 * `session:windowId`. The bridge has no client of its own, so `display-message -p '#S'` names
 * whichever session tmux used last, not necessarily the one the user sits in; it is only the
 * fallback with no client attached.
 */
export async function getMainSession(): Promise<string | null> {
  try {
    const attached = mostActive(await tmuxRows(["list-clients"], ["client_activity", "client_session"]))?.client_session;
    const session = attached || (await Bun.$`tmux display-message -p '#S'`.quiet().text()).trim();
    if (!session) return null;
    // With the window id, `new-window -a` inserts right after the active window.
    const windowId = (await Bun.$`tmux display-message -t ${session} -p '#{window_id}'`.quiet().text()).trim();
    return windowId ? `${session}:${windowId}` : session;
  } catch (err) {
    traceCatch(err);
    return null;
  }
}

/**
 * A `-F` parser peels its fixed fields off the front with this, so the free-text field a format
 * ends on can hold `sep` without shifting them. Null when `sep` is absent.
 */
function splitOnce(line: string, sep: string): [string, string] | null {
  const i = line.indexOf(sep);
  return i < 0 ? null : [line.slice(0, i), line.slice(i + sep.length)];
}

/**
 * tmux rewrites `:` and `.` in a session name to `_`, so the first `:` after `#{session_name}`
 * always ends it. The path ends at the first `FIELD_SEP`, the one split that isn't exact: a path
 * and a window name can each hold any text.
 */
export const PANE_FORMAT = `#{pane_tty} #{pane_id} #{window_index} #{session_name}:#{pane_current_path}${FIELD_SEP}#{window_name}`;

export function parsePaneLine(line: string): PaneInfo | null {
  const [tty, paneId, windowIndex, ...rest] = line.split(" ");
  const session = splitOnce(rest.join(" "), ":");
  const pathAndName = session && splitOnce(session[1], FIELD_SEP);
  if (tty === undefined || !paneId || !windowIndex || !session || !pathAndName) return null;
  return {
    tty,
    paneId,
    sessionName: session[0],
    windowIndex: parseInt(windowIndex, 10),
    windowName: pathAndName[1],
    currentPath: pathAndName[0],
  };
}

/** Empty when tmux fails or hangs too, so an empty list doesn't mean there are no panes. */
export async function listPanes(): Promise<PaneInfo[]> {
  try {
    const output = await retryOnDeadline(() => Bun.$`tmux list-panes -a -F ${PANE_FORMAT}`.quiet().text(), 5000, "tmux list-panes");

    // No trim: a pane with no tty leads its line with a space, and the first line's would go.
    return output
      .split("\n")
      .map(parsePaneLine)
      .filter((p) => p !== null);
  } catch (err) {
    traceCatch(err);
    return [];
  }
}

/** The `:` ends the session name, as in `PANE_FORMAT`; the free-text path is last. */
export const PANE_COORD_FORMAT = "#{pane_id} #{window_index}.#{pane_index} #{session_name}:#{pane_current_path}";

export function parsePaneCoordLine(line: string): PaneCoord | null {
  const [paneId, windowPane, ...rest] = line.split(" ");
  const session = splitOnce(rest.join(" "), ":");
  if (!paneId || !windowPane || !session) return null;
  return { paneId, coord: `${session[0]}:${windowPane}`, cwd: session[1] };
}

/** The `:` ends the session name, as in `PANE_FORMAT`; the free-text window name is last. */
export const WINDOW_FORMAT = "#{window_index} #{session_name}:#{window_name}";

export function parseWindowLine(line: string): Pick<PaneInfo, "sessionName" | "windowIndex" | "windowName"> | null {
  const index = splitOnce(line, " ");
  const session = index && splitOnce(index[1], ":");
  if (!index || !index[0] || !session) return null;
  return { sessionName: session[0], windowIndex: parseInt(index[0], 10), windowName: session[1] };
}

type Capture = { paneId: string; escapes: boolean; done: (text: Promise<string>) => void };
let captures: Capture[] = [];
const captureArgs = ({ paneId, escapes }: Capture) => ["capture-pane", "-t", paneId, "-p", "-J", "-S", "-50", ...(escapes ? ["-e"] : [])];
const captureOne = (c: Capture) =>
  retryOnDeadline(() => Bun.$`tmux ${captureArgs(c)}`.quiet().text(), 5000, "tmux capture-pane").catch((err: unknown) => {
    traceCatch(err);
    return "";
  });

/** tmux drops the rest of a command line at the first command that fails, as one for a pane that has closed does. */
async function captureTogether(batch: Capture[]): Promise<void> {
  const cut = `claude0-${crypto.randomUUID()}`;
  const args = batch.flatMap((c) => [...captureArgs(c), ";", "display-message", "-p", cut, ";"]).slice(0, -1);
  let texts: string[] = [];
  try {
    const output = await retryOnDeadline(() => Bun.$`tmux ${args}`.quiet().nothrow().text(), 5000, "tmux capture-pane");
    texts = output.split(`${cut}\n`).slice(0, -1);
  } catch (err) {
    traceCatch(err);
  }
  batch.forEach((c, i) => c.done(texts[i] === undefined ? captureOne(c) : Promise.resolve(texts[i])));
}

/**
 * The pane's visible text plus up to 50 lines of scrollback; "" when tmux fails.
 * `detectStatus` patterns need a pane wide enough that the spinner and prompt lines don't wrap.
 * Don't reflow a pane to get that: only sessions without a native or hook-log status depend on it.
 * Captures asked for at once share one tmux process: discovery wants every session's pane.
 */
export function capturePane(paneId: string, { escapes = false }: { escapes?: boolean } = {}): Promise<string> {
  return new Promise((done) => {
    captures.push({ paneId, escapes, done });
    if (captures.length > 1) return;
    setImmediate(() => {
      const batch = captures;
      captures = [];
      if (batch.length === 1) batch[0]!.done(captureOne(batch[0]!));
      else void captureTogether(batch);
    });
  });
}

export async function renameWindow(sessionName: string, windowIndex: number, name: string): Promise<void> {
  try {
    // Not Bun.$: with several interpolated variables holding characters like ⚡, its internal
    // variable names leak into the arguments.
    Bun.spawnSync(["tmux", "rename-window", "-t", `${sessionName}:${windowIndex}`, name]);
  } catch (err) {
    traceCatch(err);
  }
}

export async function killPane(paneId: string): Promise<void> {
  try {
    await Bun.$`tmux kill-pane -t ${paneId}`.quiet();
  } catch (err) {
    traceCatch(err);
  }
}

export async function getWindowName(sessionName: string, windowIndex: number): Promise<string> {
  try {
    const output = await Bun.$`tmux display-message -t ${sessionName}:${windowIndex} -p '#{window_name}'`.quiet().text();
    return output.trim();
  } catch (err) {
    traceCatch(err);
    return "";
  }
}

/** `-c` names a client, so it works from background processes that aren't attached to one. */
export async function displayMessage(message: string): Promise<void> {
  try {
    const client = await mostActiveClient();
    if (client) {
      await Bun.$`tmux display-message -c ${client} ${message}`.quiet();
    }
  } catch (err) {
    traceCatch(err);
  }
}

/** False when tmux refused the keys, which means the pane closed and nothing was typed. */
function typeInto(paneId: string, args: string[]): boolean {
  try {
    return Bun.spawnSync(["tmux", "send-keys", "-t", paneId, ...args]).exitCode === 0;
  } catch (err) {
    traceCatch(err);
    return false;
  }
}

/** In a sidebar pane's start_command: how the renderer and the monitor tell it from a work pane. */
export const SIDEBAR_STUB_MARK = "sidebar-pane";

/** The shortest pause between keys, in ms, that landed every one in Claude's TUI; 130 dropped some. */
export const KEY_GAP = 250;

/** `key` is a tmux key name ("Up", "C-u"). False: see `typeInto`. */
export async function sendKey(paneId: string, key: string, times = 1): Promise<boolean> {
  return typeInto(paneId, ["-N", String(times), key]);
}

/** Sends no Enter. False: see `typeInto`. */
export async function sendLiteral(paneId: string, text: string): Promise<boolean> {
  // `--` ends option parsing: tmux reads a message starting with `-` (a bullet list) as a flag
  // otherwise, and types nothing.
  return typeInto(paneId, ["-l", "--", text]);
}

/**
 * Bracketed-paste markers make this a terminal paste, which is what gets an image path attached as
 * `[Image #N]`; typed bare, the path stays text. Claude reads the file's bytes at paste time, so it
 * must exist now and can be deleted after submit.
 */
export async function sendBracketedPaste(paneId: string, text: string): Promise<boolean> {
  return typeInto(paneId, ["-l", `\x1b[200~${text}\x1b[201~`]);
}

export type ClaudeWindow = Pick<PaneInfo, "paneId" | "sessionName" | "windowIndex"> & { windowId: string };

const NEW_WINDOW_FIELDS = ["pane_id", "window_id", "window_index", "session_name"] as const;

export const NEW_WINDOW_FORMAT = tmuxFormat(NEW_WINDOW_FIELDS);

export function parseNewWindow(out: string): ClaudeWindow | null {
  const [row] = parseTmuxRows(NEW_WINDOW_FIELDS, out);
  if (!row?.pane_id || !row.window_id || !row.window_index || !row.session_name) return null;
  return { paneId: row.pane_id, windowId: row.window_id, sessionName: row.session_name, windowIndex: Number(row.window_index) };
}

interface ClaudeWindowOptions {
  dir: string;
  /** The window to open beside: a window id or `getMainSession()`. Absent: last in the session tmux used most recently. */
  after?: string;
  /** Absent: the monitor names it on its next tick. */
  name?: string;
  /** A line printed above Claude's screen. */
  banner?: string;
}

/**
 * The only way claude0 opens a Claude window. Throws when tmux refused or reported no window back.
 * `-d`: a non-detached `new-window` never returns to a process with no terminal, and it would steal
 * the focus of whoever is at the desk. The caller selects the window if it should show.
 * One string, not a word list: tmux runs that through `$SHELL -c`, and only a shell gives the
 * bridge's and the daemon's windows the PATH and environment claude needs. The trailing login shell
 * keeps the window open after claude exits, so a failed launch can be read.
 */
export async function openClaudeWindow(launch: ClaudeLaunch, { dir, after, name, banner }: ClaudeWindowOptions): Promise<ClaudeWindow> {
  const command = `${banner ? `echo ${shellQuote(banner)}; ` : ""}${claudeCommand(launch)}; exec ${USER_SHELL} -l`;
  const place = after ? ["-a", "-t", after] : [];
  const named = name ? ["-n", name] : [];
  const args = ["-d", ...place, ...named, "-c", dir, "-P", "-F", NEW_WINDOW_FORMAT, command];
  const window = parseNewWindow(await Bun.$`tmux new-window ${args}`.quiet().text());
  if (!window) throw new Error("tmux reported no window for the new Claude session");
  return window;
}

/**
 * One key at a time: tmux sends a batch in one write, and Claude's TUI then drops arrow keys and
 * mangles quick digits.
 */
async function sendKeysSequential(paneId: string, keys: string[]): Promise<boolean> {
  for (const key of keys) {
    if (!(await sendKey(paneId, key))) return false;
    await Bun.sleep(KEY_GAP);
  }
  return true;
}

/**
 * Answers the on-screen AskUserQuestion with option numbers: a digit picks the same option wherever
 * the cursor is, and arrow keys can get dropped. Check first that the picker is on screen
 * (`isQuestionPickerOpen`). False when the pane closed before every key landed.
 */
export async function answerQuestion(paneId: string, selections: (number | number[])[]): Promise<boolean> {
  if (!(await sendKeysSequential(paneId, answerKeys(selections)))) return false;
  // The keys end with the Enter that submits the "Review your answers" screen. A busy pane can get
  // it before that screen has painted and drop it, so press it again, but only while the screen
  // still shows.
  if (await isAnswerReviewOpen(paneId)) return sendKey(paneId, "Enter");
  return true;
}

/** Matches only the unconfirmed review screen, so the extra Enter can't answer a question tab. */
async function isAnswerReviewOpen(paneId: string): Promise<boolean> {
  await Bun.sleep(400); // let the review screen finish painting
  const bottom = (await capturePane(paneId)).split("\n").slice(-20).join("\n");
  return /Ready to submit your answers\?|❯\s*1\.\s*Submit answers/i.test(bottom);
}

/**
 * Check before sending answer keys (`pickerTakesDigits`). The pause keeps a widget caught mid-repaint
 * from reading as absent.
 */
export async function isQuestionPickerOpen(paneId: string): Promise<boolean> {
  await Bun.sleep(400);
  return pickerTakesDigits(await capturePane(paneId));
}

/** Without a picker the keys are swallowed silently; on a focused free-text row the digits become the answer's text. */
export function pickerTakesDigits(capturedOutput: string): boolean {
  return questionPickerVisible(capturedOutput) && !freeTextRowFocused(capturedOutput);
}

/**
 * Scroll a fullscreen Claude pane to its bottom. A picker that arrives while the user is scrolled
 * up is off-screen (only a "Waiting for your answer (ctrl+End) ↓" pill shows), so every on-screen
 * check reads it as absent. Ctrl+End does nothing at the bottom, and leaves a draft and its cursor
 * alone.
 */
export async function scrollToBottom(paneId: string): Promise<void> {
  try {
    const alt = (await Bun.$`tmux display-message -p -t ${paneId} '#{alternate_on}'`.quiet().text()).trim();
    if (alt === "1") await sendKey(paneId, "C-End");
  } catch (err) {
    traceCatch(err);
  }
}

/**
 * Whether the user is at the desk looking at this pane. Keep the three probes in sync with the
 * focus gate of `question-pretooluse.sh` (cli.ts), but not its polarity: this one releases a hold,
 * so any error or doubt returns false (keep holding), while the gate fails toward the native
 * widget.
 */
export async function atDeskFocus(paneId: string): Promise<boolean> {
  try {
    const wa = (await Bun.$`tmux display-message -p -t ${paneId} '#{window_active}'`.quiet().text()).trim();
    if (wa !== "1") return false;
    const session = (await Bun.$`tmux display-message -p -t ${paneId} '#{session_name}'`.quiet().text()).trim();
    if (!session) return false;
    const clients = (await Bun.$`tmux list-clients -t ${session}`.quiet().text()).trim();
    if (!clients) return false;
    return (await clientActivityPresence(session)) === "present";
  } catch (err) {
    traceCatch(err);
    return false;
  }
}

/**
 * Whether the picker's "Type something." row has focus: digits then type text instead of picking an
 * option, so no key is safe to send. The `ctrl+g to edit` footer shows only while it does.
 */
function freeTextRowFocused(capturedOutput: string): boolean {
  const bottom = capturedOutput.trimEnd().split("\n").slice(-20).join("\n");
  return /ctrl\+g to edit/i.test(bottom);
}

/**
 * The digit of the picker's own "Chat about this" row, read from the screen and never computed from
 * the question, so it survives layout differences. Null when the row isn't found.
 */
export function chatRowKey(capturedOutput: string): string | null {
  const bottom = capturedOutput.trimEnd().split("\n").slice(-20).join("\n");
  const m = bottom.match(/(\d)\.\s+Chat about this/i);
  return m ? m[1]! : null;
}

/**
 * Press the picker's "Chat about this" row: Claude gives up the question and waits for the phone's
 * message, as after the hook's clarify decision.
 * Sends nothing (`not-presented`) without a picker, over a permission prompt (a digit would answer
 * it), or on a focused free-text row. When the chat row can't be read, Escape declines the question
 * instead, which still yields the turn for that message. Null once the key is sent.
 */
export async function clarifyQuestion(paneId: string): Promise<"not-presented" | "no-pane" | null> {
  await Bun.sleep(400); // settle, as in isQuestionPickerOpen
  const captured = await capturePane(paneId);
  if (!questionPickerVisible(captured) || isPermissionPrompt(captured)) return "not-presented";
  if (freeTextRowFocused(captured)) return "not-presented";
  return (await sendKey(paneId, chatRowKey(captured) ?? "Escape")) ? null : "no-pane";
}

/** One question and several are different widgets. */
export function answerKeys(selections: (number | number[])[]): string[] {
  return selections.length === 1 ? questionAnswerKeys(selections[0]!) : multiQuestionKeys(selections);
}

/**
 * `selection` is 0-based, the menu's digits 1-based.
 * A single-select digit submits by itself. An Enter after it would land in the composer and send
 * whatever draft the Mac has there.
 * A multi-select's digits toggle, then `Right` moves to the Submit tab.
 */
function questionAnswerKeys(selection: number | number[]): string[] {
  if (typeof selection === "number") {
    return [String(selection + 1)];
  }
  const sorted = [...new Set(selection)].sort((a, b) => a - b);
  return [...sorted.map((idx) => String(idx + 1)), "Right", "Enter"];
}

function selectionDigits(selection: number | number[]): string[] {
  if (typeof selection === "number") return [String(selection + 1)];
  return [...new Set(selection)].sort((a, b) => a - b).map((idx) => String(idx + 1));
}

/**
 * Keys for several questions, which show as tabs ending in a Submit tab (checked live on Claude
 * 2.1.x).
 * `Left` once per question brings focus to the first tab from any other, the Submit tab included;
 * it doesn't wrap, so extra presses are safe.
 * A single-select digit also moves to the next tab, so no `Right` follows it. A multi-select's
 * digits only toggle, so `Right` moves on, even with none chosen. No question takes an Enter of its
 * own.
 */
function multiQuestionKeys(selections: (number | number[])[]): string[] {
  const keys: string[] = [];
  for (let i = 0; i < selections.length; i++) keys.push("Left");
  for (const selection of selections) {
    keys.push(...selectionDigits(selection));
    if (Array.isArray(selection)) keys.push("Right");
  }
  keys.push("Enter");
  return keys;
}

export async function switchToPane(paneId: string, sessionName: string, windowIndex: number): Promise<void> {
  try {
    await Bun.$`tmux select-window -t ${sessionName}:${windowIndex}`.quiet();
    await Bun.$`tmux select-pane -t ${paneId}`.quiet();
  } catch (err) {
    traceCatch(err);
  }
}
