// The shell screen: run one command on the host and read its output (ADR 30).
import { useRef, useEffect, useState } from "preact/hooks";
import { signal } from "@preact/signals";
import { formatTimeAgo } from "/time-ago.js";
import { html } from "./markup.js";
import { error, showShell, tick } from "./state.js";
import { NO_RESPONSE } from "./net.js";
import { bridgeJson } from "./bridge-json.js";
import { useSwipeBack } from "./swipe-back.js";
import { BASH_CLAMP_LINES } from "./turn.js";
import { traceCatch } from "./trace.js";
import { SHELL_RUN_LIMIT_MS } from "/shell-limit.js";

// The host's run limit plus the reply's trip back: the default 12s request timeout would
// give up on a command still running.
const SHELL_REPLY_TIMEOUT_MS = SHELL_RUN_LIMIT_MS + 15_000;

/**
 * @typedef {import("../../types").ShellRefusal} ShellRefusal
 * @typedef {import("../../types").ShellRequest} ShellRequest
 * @typedef {import("../../types").ShellRun} ShellRun
 * @typedef {import("../../types").ShellRunReply} ShellRunReply
 * @typedef {import("../../types").ShellScrollback} ShellScrollback
 */

/** @type {import("@preact/signals").Signal<ShellRun[] | null>} */
const shellRuns = signal(null); // scrollback from GET /shell: null = loading, [] = empty
const shellPending = signal(""); // command in flight (one at a time — the bridge refuses a second)

export async function openShell() {
  showShell.value = true;
  shellRuns.value = null;
  try {
    const r = await fetch("/shell");
    /** @type {ShellScrollback | null} */
    const data = r.ok ? await bridgeJson(r) : null;
    shellRuns.value = data ? data.runs : [];
  } catch (err) {
    traceCatch(err);
    shellRuns.value = [];
  }
}

// One shell run in the scrollback, in the bang-turn dress: command bubble, stdout rail,
// stderr rail, then a foot naming a non-zero exit or a kill plus when it ran. Wide output
// scrolls sideways rather than wrapping (see .shellrun in index.html) — `ls -l` wrapped
// at phone width is unreadable. Only the latest run shows in full: older ones clamp to
// a few lines behind a tap, since the last output is what the sheet was opened for.
/** @param {{ run: ShellRun, latest: boolean }} props */
function ShellRunRow({ run, latest }) {
  const [expanded, setExpanded] = useState(false);
  const lines = run.stdout ? run.stdout.replace(/\n$/, "").split("\n") : [];
  const clamped = !latest && !expanded && lines.length > BASH_CLAMP_LINES;
  const shown = clamped ? lines.slice(0, BASH_CLAMP_LINES).join("\n") : lines.join("\n");
  const status = run.exit === null ? "killed" : run.exit !== 0 ? `exit ${run.exit}` : "";
  const foot = [status, run.truncated ? "output truncated" : "", formatTimeAgo(new Date(run.at).toISOString(), { now: tick.value })]
    .filter(Boolean)
    .join(" · ");
  return html`<div class="turn shellrun">
    <div class="bang-cmd"><span class="glyph">$</span>${run.command}</div>
    ${shown && html`<div class="bang-out"><pre>${shown}</pre></div>`}
    ${
      clamped &&
      html`<div class="bang-more" onClick=${() => setExpanded(true)}>
      … +${lines.length - BASH_CLAMP_LINES} lines
    </div>`
    }
    ${run.stderr && html`<div class="bang-out err"><pre>${run.stderr.replace(/\n$/, "")}</pre></div>`}
    <div class=${"shellfoot" + (status ? " bad" : "")}>${foot}</div>
    <div class="bang-gap"></div>
  </div>`;
}

// The shell sheet: a one-shot command runner on the host — paste a line (the account
// switch command from whichclaudio is the reason it exists), read what it printed, go
// back to the sessions. Not a terminal: no tty, no interaction, Enter inserts a newline
// so a pasted multi-line command is never fired early. The scrollback is the bridge's
// (memory only), so leaving and returning still shows the last runs.
export function Shell() {
  const { rootRef } = useSwipeBack(() => (showShell.value = false));
  const ref = useRef(/** @type {HTMLTextAreaElement | null} */ (null));
  const scrollRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const [hasText, setHasText] = useState(false);
  const runs = shellRuns.value;
  const pending = shellPending.value;
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [runs, pending]);
  async function run() {
    const el = ref.current;
    const command = el ? el.value.trim() : "";
    if (!el || !command || shellPending.value) return;
    shellPending.value = command;
    el.value = "";
    setHasText(false);
    try {
      const r = await fetch("/shell", {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: AbortSignal.timeout(SHELL_REPLY_TIMEOUT_MS),
        body: JSON.stringify(/** @satisfies {ShellRequest} */ ({ command })),
      });
      /** @type {ShellRunReply | Partial<ShellRefusal>} */
      let data;
      try {
        data = await bridgeJson(r);
      } catch (err) {
        traceCatch(err);
        data = {};
      }
      if (r.ok && data.ok === true) shellRuns.value = [...(shellRuns.value || []), data.run];
      else error.value = data.ok === false && data.reason === "busy" ? "a command is still running" : "command failed to run";
    } catch (err) {
      traceCatch(err);
      error.value = NO_RESPONSE;
    } finally {
      shellPending.value = "";
    }
  }
  return html`
    <div class="screen" ref=${rootRef}>
      <div class="listhead">
        <button class="iconbtn" onClick=${() => (showShell.value = false)} aria-label="Back">‹</button>
        <h1 style="margin:0">shell</h1>
      </div>
      <div class="scroll thread" ref=${scrollRef}>
        ${error.value && error.value !== NO_RESPONSE && html`<div class="err">${error.value}</div>`}
        ${runs === null && html`<div class="sub" style="padding:8px">loading…</div>`}
        ${runs && runs.length === 0 && !pending && html`<div class="shellhint">one command at a time, run on the host as you from your home directory · no tty, ${SHELL_RUN_LIMIT_MS / 1000}s limit · output stays until the bridge restarts</div>`}
        ${runs && runs.map((r, i) => html`<${ShellRunRow} run=${r} latest=${!pending && i === runs.length - 1} key=${r.at} />`)}
        ${
          pending &&
          html`<div class="turn shellrun">
          <div class="bang-cmd pending"><span class="glyph">$</span>${pending}</div>
          <div class="shellfoot">running…</div>
          <div class="bang-gap"></div>
        </div>`
        }
      </div>
      <div class="dock">
        <div class="dock-inner">
          <div class="composer">
            <div class="field bashfield">
              <span class="bangglyph">$</span>
              <textarea
                ref=${ref}
                rows="1"
                placeholder="command…"
                autocapitalize="none"
                autocorrect="off"
                spellcheck="false"
                autocomplete="off"
                disabled=${!!pending}
                onInput=${(/** @type {import("./markup.js").ElementEvent<Event, HTMLTextAreaElement>} */ e) => setHasText(!!e.currentTarget.value.trim())}
              ></textarea>
            </div>
            <button class="send" disabled=${!hasText || !!pending} onClick=${run} aria-label="Run">↑</button>
          </div>
        </div>
      </div>
    </div>
  `;
}
