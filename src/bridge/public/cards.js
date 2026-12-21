// Questions and approvals end the report. Terminal dialogs stay in the dock.
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { formatWakeAbs } from "/wake-abs.js";
import { html } from "./markup.js";
import { clarifying, composerPrefill, deciding, decidingDialog, decidingQuestion, selectedId } from "./state.js";
import { dialogSig, editedPath } from "./transcript.js";
import { NO_RESPONSE } from "./net.js";
import { bridgeJson } from "./bridge-json.js";
import { flashError, notify } from "./feedback.js";
import { clearStatusOverlay, refreshSessionsSoon, refreshTranscript, refreshTranscriptSoon, setUnblockOverlay } from "./data.js";
import { action } from "./actions.js";

/**
 * @typedef {import("../../types").PendingQuestion} PendingQuestion
 * @typedef {Set<number> | number | null} QuestionPick a question's answer so far: a multi-select
 *   question's chosen option indices, else the one chosen index, or null before a choice
 */
/** @typedef {import("../../types").AnswerReply} AnswerReply */
/** @typedef {import("../../types").AnswerRequest} AnswerRequest */
/** @typedef {import("../../types").ClarifyReply} ClarifyReply */
/** @typedef {import("../../types").DecisionRequest} DecisionRequest */
/** @typedef {import("../../types").DialogChoice} DialogChoice */
/** @typedef {import("../../types").DialogRequest} DialogRequest */
/** @typedef {import("../../types").HandoffRequest} HandoffRequest */

// The initial scroll belongs to Detail (including search and restored reading positions).
// Only an explicit change of step or expanded command should move the reader here.
/** @param {unknown} value @param {() => void} onResize */
function useDecisionResize(value, onResize) {
  const previous = useRef(value);
  useLayoutEffect(() => {
    if (value !== previous.current) onResize();
    previous.current = value;
  }, [value]);
}

/** @param {{ label: string, hint: string, title: string }} props */
function DecisionHeading({ label, hint, title }) {
  return html`
    <div class="decision-cue">
      <strong><span aria-hidden="true">❯</span>${label}</strong>
      <span>${hint}</span>
    </div>
    <h2>${title}</h2>
  `;
}

/** @param {{ questions: PendingQuestion[], toolUseId: string, onResize: () => void }} props */
export function QuestionCard({ questions, toolUseId, onResize }) {
  // Optimistic: unlock the composer on answer, before the POST and refetch. Reverts with
  // a bespoke message on failure. Raw fetch (not action(), which auto-flashes the raw
  // reason code). After a SUCCESSFUL answer there is no idle transcript poll and a
  // swallowed answer produces no SSE event, so a verify timer drives the refetch: if
  // the SAME question is still open ~8s after the server accepted, the answer didn't
  // land — re-show the card so the user can retry, instead of hiding it forever.
  // (The old blind 5s timer re-showed the card during ordinarily-slow successful
  // resolutions, inviting the double-tap this replaced.)
  const post = (/** @type {AnswerRequest["selections"]} */ selections) => {
    const id = selectedId.value;
    if (!id) return;
    decidingQuestion.value = { id, toolUseId };
    // An answered question resumes the turn — optimistic running, like a send.
    setUnblockOverlay(id);
    const active = () => {
      const dq = decidingQuestion.value;
      return dq && dq.id === id && dq.toolUseId === toolUseId;
    };
    fetch(`/sessions/${encodeURIComponent(id)}/answer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(/** @satisfies {AnswerRequest} */ ({ selections, toolUseId })),
    })
      .then(async (r) => {
        /** @type {Partial<AnswerReply>} */
        let d;
        try {
          d = await bridgeJson(r);
        } catch {
          d = {};
        }
        return d;
      })
      .then((d) => {
        if (!active()) return; // reconciled or superseded while the POST was in flight
        if (d && d.ok) {
          refreshTranscriptSoon();
          refreshSessionsSoon();
          setTimeout(() => {
            if (!active()) return;
            if (selectedId.value !== id) return void (decidingQuestion.value = null); // left the session
            void refreshTranscript().then(() => {
              if (!active()) return; // the refetch reconciled it — answer landed
              decidingQuestion.value = null;
              flashError("✗ answer may not have landed — try again");
            });
          }, 8000);
        } else {
          decidingQuestion.value = null;
          clearStatusOverlay(id); // the answer didn't land — no turn is resuming
          const reason = (d && d.reason) || "answer failed";
          if (reason === "stale-question") {
            flashError("✗ question changed — refreshing");
            void refreshTranscript();
          } else if (reason === "not-presented") {
            flashError("✗ couldn't reach the prompt — check the Mac");
          } else {
            flashError(`✗ ${reason}`);
          }
        }
      })
      .catch(() => {
        if (active()) decidingQuestion.value = null;
        clearStatusOverlay(id);
        flashError(`✗ ${NO_RESPONSE}`);
      });
  };
  // "Chat about this": decline the whole prompt (regardless of wizard step) so the agent
  // yields and waits for a typed message. Optimistically flip to the composer + focus it;
  // a bare fetch (not action(), whose refreshTranscript would flicker the card back before
  // the deny resolves) drives the server, reverting only on failure.
  const chat = () => {
    const id = selectedId.value;
    if (!id) return;
    clarifying.value = id;
    composerPrefill.value = { text: "", sessionId: id }; // focus composer → raise keyboard
    const revert = (/** @type {string} */ reason) => {
      flashError(`✗ ${reason}`);
      if (clarifying.value === id) clarifying.value = null;
    };
    fetch(`/sessions/${encodeURIComponent(id)}/clarify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    })
      .then(async (r) => {
        /** @type {Partial<ClarifyReply>} */
        let d;
        try {
          d = await bridgeJson(r);
        } catch {
          d = {};
        }
        return d;
      })
      .then((d) => {
        // not-presented = the question isn't answerable right now (picker not on
        // screen, a permission prompt is up, or someone's typing in it at the desk) —
        // say so rather than echo the code.
        if (d && d.ok === false) {
          revert(d.reason === "not-presented" ? "question is busy on the desk — try again" : d.reason || "clarify failed");
          return;
        }
        // The deny resolving produces no reliable broadcast, so drive the reconcile
        // ourselves — same shape as the answer path's verify timer. The old blind 5s
        // timeout re-showed the card from STALE data whenever nothing had refetched in
        // between; only a question still open in a fresh transcript may re-show it.
        refreshTranscriptSoon();
        setTimeout(() => {
          if (clarifying.value !== id) return; // reconciled — the question resolved
          if (selectedId.value !== id) return void (clarifying.value = null); // left the session
          void refreshTranscript().then(() => {
            if (clarifying.value !== id) return; // the refetch reconciled it — deny landed
            clarifying.value = null;
            flashError("✗ chat about this may not have landed — try again");
          });
        }, 8000);
      })
      .catch(() => revert(NO_RESPONSE));
  };

  const [step, setStep] = useState(0);
  useDecisionResize(step, onResize);
  const [picks, setPicks] = useState(/** @returns {QuestionPick[]} */ () => questions.map((q) => (q.multiSelect ? new Set() : null)));
  const current = questions[step];
  const pick = picks[step];
  const wizard = questions.length > 1;
  const last = step === questions.length - 1;
  if (!current) return null;
  const q = current;
  /** @param {number} i */
  function choose(i) {
    if (!wizard && !q.multiSelect) return post([i]);
    const next = picks.slice();
    if (pick instanceof Set) {
      const chosen = new Set(pick);
      pick.has(i) ? chosen.delete(i) : chosen.add(i);
      next[step] = chosen;
    } else next[step] = i;
    setPicks(next);
  }

  // /answer takes one index or sorted set of indices per question. In a wizard
  // only the single-select questions are required.
  const ready = wizard ? picks.every((p) => p != null) : !!(pick instanceof Set && pick.size);
  const submit = () => {
    const selections = picks.map((p) => (p instanceof Set ? [...p].sort((a, b) => a - b) : p));
    if (selections.every((s) => s != null)) post(selections); // holds whenever Submit is enabled (`ready`); narrows out the nulls
  };
  const hint = q.multiSelect ? (wizard ? "Choose any" : "Choose one or more") : "Choose one";
  return html`
    <section class="decision question">
      <${DecisionHeading} label="Answer needed" hint=${wizard ? `${step + 1} of ${questions.length} · ${hint}` : hint} title=${q.question} />
      ${q.options.map((o, i) => {
        const selected = pick instanceof Set ? pick.has(i) : pick === i;
        return html`
          <button class="opt" key=${i} aria-pressed=${wizard || q.multiSelect ? selected : undefined} onClick=${() => choose(i)}>
            <span class="opt-key" aria-hidden="true">${q.multiSelect ? (selected ? "✓" : "") : i + 1}</span>
            <span class="opt-copy">
              <span class="opt-label">${o.label}</span>
              ${o.description && html`<span class="opt-desc">${o.description}</span>`}
              ${o.preview && html`<code class="opt-preview">${o.preview}</code>`}
            </span>
          </button>
        `;
      })}
      ${
        (wizard || q.multiSelect) &&
        html`<div class="qnav">
          ${wizard && html`<button disabled=${step === 0} onClick=${() => setStep(step - 1)}>Back</button>`}
          ${
            last
              ? html`<button class="opt-submit" disabled=${!ready} onClick=${submit}>Submit${!wizard && pick instanceof Set && pick.size ? ` (${pick.size})` : ""}</button>`
              : html`<button class="opt-submit" disabled=${pick == null} onClick=${() => setStep(step + 1)}>Next</button>`
          }
        </div>`
      }
      <button class="chat-about" onClick=${chat}>
        <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
          <path d="M11 16.1H7l-4.6 3L3.8 14A6.4 6.4 0 0 1 2 9.7 6.8 6.8 0 0 1 8.8 3h2.7A6.5 6.5 0 0 1 18 9.65 6.48 6.48 0 0 1 11 16.1ZM7.3 9.6h.1m2.75 0h.1m2.75 0h.1m7.38-.08A6.08 6.08 0 0 1 20 17l1.2 4.1-4.5-2.3h-3.2a5.4 5.4 0 0 1-3.15-1" />
        </svg>
        <span>
          <strong>Chat about this</strong>
          <small>${wizard || q.multiSelect ? "Dismiss without submitting your choices." : "Dismiss the question and type a reply."}</small>
        </span>
      </button>
    </section>
  `;
}

// Commands that can lose data / escalate / hit the network — surfaced loudly so a
// remote, eyes-off approval isn't a same-looking tap as a harmless one.
const DESTRUCTIVE =
  /\b(rm\s+-[a-z]*[rf]|rmdir|git\s+(push|reset|clean)|sudo|dd\b|mkfs|chmod\s+-R|chown\s+-R|truncate|shutdown|reboot|kill(all)?)\b|>\s*\/|:\(\)\s*\{/;

// Colour just the shell preview. Heredocs may contain any language. Keep every
// token as text so selecting the expanded code copies the exact original command.
/** @param {string} line */
function shellLine(line) {
  let start = true;
  return line.split(/(\s+|[;&|<>]+)/).map((token) => {
    if (!token.trim()) return token;
    const operator = /^[;&|<>]/.test(token);
    const kind = operator ? "operator" : start ? "program" : /^[-"']/.test(token) ? "arg" : "";
    start = /^[;&|]/.test(token);
    return kind ? html`<span class=${kind}>${token}</span>` : token;
  });
}

/** @param {{ command: string, onResize: () => void }} props */
function Command({ command, onResize }) {
  const [open, setOpen] = useState(false);
  useDecisionResize(open, onResize);
  const lines = command.split("\n");
  const long = lines.length > 4 || command.length > 160;
  // A setup line like "cd" can hide the action. Skip blank leading lines only in a clipped preview.
  const start =
    long && !open
      ? Math.max(
          0,
          lines.findIndex((line) => line.trim()),
        )
      : 0;
  const preview = long && !open ? lines.slice(start, start + 4).join("\n") : command;
  const shown = !open && preview.length > 160 ? preview.slice(0, 160) + "…" : preview;
  const first = shown.split("\n", 1)[0] ?? "";
  const label = lines.length > 4 ? `Show all ${lines.length} lines` : "Show full command";
  const toggle = () =>
    long &&
    html`<button class="disclose" aria-expanded=${open} onClick=${() => setOpen(!open)}>
      ${open ? "Collapse command" : label}
    </button>`;
  return html`
    <div class="snippet">
      ${open && toggle()}
      <div class="listing">
        <span aria-hidden="true">$</span>
        <pre><code>${shellLine(first)}${shown.slice(first.length)}</code></pre>
      </div>
      ${toggle()}
    </div>
  `;
}

/** @param {{ approval: import("../../types").ApprovalCard, onResize: () => void }} props */
export function ApprovalCard({ approval, onResize }) {
  const input = approval.input || {};
  // A snooze-self call reads as its wake time and prompt (the bridge parses the command).
  const snooze = approval.snooze;
  const command = !snooze && typeof input.command === "string" ? input.command : "";
  const detail = snooze ? "" : command || editedPath(input);
  // Any other tool (MCP mostly) shows its arguments, so the card never reads as a bare tool
  // name: a `message` (Slack's send) as its raw text, the rest as `key: value` lines. The message
  // is Slack mrkdwn, not GFM: rendered as markdown, `~7k … ~5k` struck through and `*bold*` went
  // italic. Nested values print as JSON: dropping them would hide what a write sends (a Linear
  // save_issue's `patch`).
  const message = !detail && !snooze && typeof input.message === "string" ? input.message : "";
  const args =
    detail || snooze
      ? ""
      : Object.entries(input)
          .filter(([k, v]) => !(k === "message" && message) && k !== "description" && v != null)
          .map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v, null, 2) : v}`)
          .join("\n");
  const risky = typeof input.command === "string" && DESTRUCTIVE.test(input.command);
  // Unlock the editor on tap. Revert on failure or if the prompt stays up.
  /** @param {"allow" | "deny"} decision */
  function decide(decision) {
    const id = selectedId.value;
    if (!id) return;
    deciding.value = id;
    // Allow unblocks the tool — the turn resumes running; the overlay says so now
    // rather than after the server's recompute. (Deny also resumes: Claude continues
    // the turn with the refusal.)
    setUnblockOverlay(id);
    // The tool this card shows: the bridge refuses if another one is waiting now.
    void action(
      `/sessions/${encodeURIComponent(id)}/decision`,
      /** @satisfies {DecisionRequest} */ ({ decision, toolUseId: approval.tool_use_id }),
    ).then((ok) => {
      if (!ok) {
        clearStatusOverlay(id);
        if (deciding.value === id) deciding.value = null;
        void refreshTranscript(); // a refused card is stale or gone: show what is up now
      }
    });
    setTimeout(() => {
      if (deciding.value === id) deciding.value = null;
    }, 5000);
  }
  const description = (typeof input.description === "string" && input.description) || (command ? "Run this command?" : "");
  const title = command && !/[.!?]$/.test(description) ? `${description}?` : description;
  return html`
    <section class="decision approval">
      <${DecisionHeading} label="Approval needed" hint=${title && approval.tool} title=${title || approval.tool} />
      ${command ? html`<${Command} command=${command} onResize=${onResize} />` : detail && html`<pre><code>${detail}</code></pre>`}
      ${snooze && html`<div class="approve-snooze">Snooze until ${formatWakeAbs(snooze.until, Date.now())}</div><pre>${snooze.reason}</pre>`}
      ${args && html`<pre><code>${args}</code></pre>`}
      ${message && html`<div class="approve-msg">${message}</div>`}
      ${
        risky &&
        html`<div class="warning">
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
            <path d="M10.3 4a2 2 0 0 1 3.4 0l8.5 14.5a2 2 0 0 1-1.7 3H3.5a2 2 0 0 1-1.7-3L10.3 4ZM12 9v5m0 3v.1" />
          </svg>
          <span>Potentially destructive. Review the command.</span>
        </div>`
      }
      <div class="approve-btns">
        <button class="btn-deny" onClick=${() => decide("deny")}>Deny</button>
        <button class="btn-allow" onClick=${() => decide("allow")}>Allow</button>
      </div>
    </section>
  `;
}

// A handoff is optional. Leave the composer and any native decision in place.
/** @param {{ current: import("../../types").PendingHandoff | undefined, sessionId: string }} props */
export function HandoffCard({ current, sessionId }) {
  // The server claims the offer before starting Claude. A push can clear
  // current while we're still waiting for the new pane to register.
  const [pending, setPending] = useState(
    /** @type {{ offer: import("../../types").PendingHandoff, decision: "approve" | "decline" } | null} */ (null),
  );
  const [handled, setHandled] = useState(/** @type {string | null} */ (null));
  const offer = pending?.offer || (current?.id !== handled && current);
  if (!offer) return null;
  const busy = pending?.decision;
  const decide = async (/** @type {"approve" | "decline"} */ decision) => {
    if (busy) return;
    setPending({ offer, decision });
    const report = (/** @type {string} */ message) => notify(sessionId === selectedId.value ? message : `${message} · ${offer.task}`);
    const result = await action(
      `/sessions/${encodeURIComponent(sessionId)}/handoff`,
      /** @satisfies {HandoffRequest} */ ({ offerId: offer.id, decision }),
      { onFailure: ({ reason }) => report(`Handoff: ${reason}`) },
    );
    setPending(null);
    if (!result) {
      refreshSessionsSoon();
    } else {
      setHandled(offer.id);
      report(result.sessionId ? "Handoff started in a linked session" : "Handoff declined");
    }
  };
  return html`<section class="card alert handoff">
    <div class="who">Linked handoff</div>
    <strong>${offer.task}</strong>
    <div class="approve-desc">${offer.repo}</div>
    <div class="approve-desc">${offer.handback ? "Completion message requested here." : "No completion message requested."}</div>
    <div class="approve-btns">
      <button class="btn-deny" disabled=${!!busy} onClick=${() => decide("decline")}>${busy === "decline" ? "Declining…" : "Decline"}</button>
      <button class="btn-allow" disabled=${!!busy} onClick=${() => decide("approve")}>${busy === "approve" ? "Starting…" : "Approve & start"}</button>
    </div>
  </section>`;
}

// A Claude Code dialog covering the input box (e.g. the "Switch model?" confirm), scraped
// from the pane. Tapping an option walks the pane's cursor there and confirms; the label
// rides along so the bridge refuses if the dialog changed underneath. Optimistic like
// ApprovalCard: the card clears on tap, reverts on failure.
/** @param {{ dialog: import("../../types").PaneDialog }} props */
export function DialogCard({ dialog }) {
  /** @param {DialogChoice} body */
  function post(body) {
    const id = selectedId.value;
    if (!id) return;
    const pin = { id, sig: dialogSig(dialog) };
    decidingDialog.value = pin;
    const clear = () => {
      if (decidingDialog.value === pin) decidingDialog.value = null;
    };
    void action(`/sessions/${encodeURIComponent(pin.id)}/dialog`, /** @satisfies {DialogRequest} */ ({ ...body, text: dialog.text })).then(
      (ok) => {
        if (ok) return;
        clear();
        void refreshTranscript(); // a refused card is stale or gone: show the dialog up now
      },
    );
    setTimeout(clear, 5000);
  }
  // A prompt taller than the pane has its header (the title) off screen.
  const [title, ...rest] = dialog.clipped ? ["… its top is off the terminal screen", ...dialog.text] : dialog.text;
  // A permission prompt raised by a subagent lands here with its command among the lines.
  const risky = rest.some((line) => DESTRUCTIVE.test(line));
  return html`
    <div class="card alert qcard">
      <div class="who ${risky ? "danger" : ""}">dialog on the terminal</div>
      ${title && html`<div class="qtext">${title}</div>`}
      <div class="dialog-body">${rest.map((line) => html`<div class="opt-desc">${line}</div>`)}</div>
      ${risky && html`<div class="risk-tag">⚠ destructive — review carefully</div>`}
      <div class="opts dialog-opts">
        ${dialog.options.map(
          (label, i) => html`
            <button class="opt" key=${i} onClick=${() => post({ option: i, label })}>
              <span class="opt-label">${label}</span>
            </button>
          `,
        )}
      </div>
      <button class="chat-about" onClick=${() => post({ dismiss: true })}>Dismiss (Esc)</button>
    </div>
  `;
}
