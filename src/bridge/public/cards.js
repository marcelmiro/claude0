import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { formatWakeAbs } from "/wake-abs.js";
import { editedPath } from "/tool-label.js";
import { html } from "./markup.js";
import { clarifying, composerPrefill, deciding, decidingDialog, decidingQuestion, selectedId } from "./state.js";
import { dialogSig } from "./transcript.js";
import { flashError, notify } from "./feedback.js";
import { clearStatusOverlay, refreshSessionsSoon, refreshTranscript, refreshTranscriptSoon, setUnblockOverlay } from "./data.js";
import { postVerb } from "./request.js";
import { action } from "./actions.js";

/**
 * @typedef {import("../../types").PendingQuestion} PendingQuestion
 * @typedef {Set<number> | number | null} QuestionPick option indices (multi-select) or one index; null before a choice
 */
/** @typedef {import("../../types").AnswerRequest} AnswerRequest */
/** @typedef {import("../../types").DialogChoice} DialogChoice */

// Not on mount: the first scroll belongs to Detail (search, a restored reading position).
/** @param {unknown} value @param {() => void} onResize */
function useDecisionResize(value, onResize) {
  const previous = useRef(value);
  useLayoutEffect(() => {
    if (value !== previous.current) onResize();
    previous.current = value;
  }, [value]);
}

/** @param {{ label: string, hint?: string, title: string }} props */
function DecisionHeading({ label, hint, title }) {
  return html`
    <div class="decision-cue">
      <strong>${label}</strong>
      ${hint && html`<span>${hint}</span>`}
    </div>
    <h2>${title}</h2>
  `;
}

/** @param {{ questions: PendingQuestion[], toolUseId: string, onResize: () => void }} props */
export function QuestionCard({ questions, toolUseId, onResize }) {
  // Unlocks the composer before the POST and refetch. An accepted answer can still be swallowed,
  // and that produces no SSE event, so a refetch checks 8s later. Never re-show the card on the
  // timer alone: a slow success would invite a double-tap. `postVerb`, not action(), which flashes
  // its own wording.
  const post = async (/** @type {AnswerRequest["selections"]} */ selections) => {
    const id = selectedId.value;
    if (!id) return;
    decidingQuestion.value = { id, toolUseId };
    setUnblockOverlay(id);
    const active = () => {
      const dq = decidingQuestion.value;
      return dq && dq.id === id && dq.toolUseId === toolUseId;
    };
    const reply = await postVerb(id, "answer", { selections, toolUseId });
    if (!active()) return; // reconciled or superseded while the POST was in flight
    if (!reply.ok) {
      decidingQuestion.value = null;
      clearStatusOverlay(id);
      if (reply.code === "stale-question") {
        flashError("✗ question changed — refreshing");
        void refreshTranscript();
      } else {
        flashError(`✗ ${reply.code === "not-presented" ? "couldn't reach the prompt — check the Mac" : reply.reason}`);
      }
      return;
    }
    refreshTranscriptSoon();
    refreshSessionsSoon();
    setTimeout(() => {
      if (!active()) return;
      if (selectedId.value !== id) return void (decidingQuestion.value = null);
      void refreshTranscript().then(() => {
        if (!active()) return; // the refetch cleared it: the answer landed
        decidingQuestion.value = null;
        flashError("✗ answer may not have landed — try again");
      });
    }, 8000);
  };
  // Declines the whole prompt, whatever the step. `postVerb`, not action(), whose refetch would
  // flicker the card back before the deny resolves.
  const chat = async () => {
    const id = selectedId.value;
    if (!id) return;
    clarifying.value = id;
    composerPrefill.value = { text: "", sessionId: id }; // focus composer → raise keyboard
    const reply = await postVerb(id, "clarify", { toolUseId });
    if (!reply.ok) {
      // not-presented: the picker is off screen, a permission prompt is up, or someone is typing in it.
      flashError(`✗ ${reply.code === "not-presented" ? "question is busy on the desk — try again" : reply.reason}`);
      if (clarifying.value === id) clarifying.value = null;
      return;
    }
    // No reliable event follows the deny. Only a refetch that still has the question may re-show
    // the card, never the stale copy held here.
    refreshTranscriptSoon();
    setTimeout(() => {
      if (clarifying.value !== id) return;
      if (selectedId.value !== id) return void (clarifying.value = null);
      void refreshTranscript().then(() => {
        if (clarifying.value !== id) return;
        clarifying.value = null;
        flashError("✗ chat about this may not have landed — try again");
      });
    }, 8000);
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
    if (!wizard && !q.multiSelect) return void post([i]);
    const next = picks.slice();
    if (pick instanceof Set) {
      const chosen = new Set(pick);
      pick.has(i) ? chosen.delete(i) : chosen.add(i);
      next[step] = chosen;
    } else next[step] = i;
    setPicks(next);
  }

  // In a wizard only the single-select questions are required.
  const ready = wizard ? picks.every((p) => p != null) : !!(pick instanceof Set && pick.size);
  const submit = () => {
    const selections = picks.map((p) => (p instanceof Set ? [...p].sort((a, b) => a - b) : p));
    if (selections.every((s) => s != null)) void post(selections); // always true once `ready`; this narrows out the nulls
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
      <button class="chat-about" onClick=${chat}>Chat about this</button>
    </section>
  `;
}

const DESTRUCTIVE =
  /\b(rm\s+-[a-z]*[rf]|rmdir|git\s+(push|reset|clean)|sudo|dd\b|mkfs|chmod\s+-R|chown\s+-R|truncate|shutdown|reboot|kill(all)?)\b|>\s*\/|:\(\)\s*\{/;

// Every token stays text, so a selection copies the exact command. Only the first line is coloured:
// a heredoc may hold any language.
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
  // Set for a snooze-self call: the bridge parses the command.
  const snooze = approval.snooze;
  const command = !snooze && typeof input.command === "string" ? input.command : "";
  const detail = snooze ? "" : command || editedPath(input);
  // Any other tool (MCP mostly) shows its arguments. `message` is Slack mrkdwn, not GFM, so it
  // stays raw: markdown would strike through `~7k … ~5k`. Nested values print as JSON: dropping
  // them would hide what a write sends.
  const message = !detail && !snooze && typeof input.message === "string" ? input.message : "";
  const args =
    detail || snooze
      ? ""
      : Object.entries(input)
          .filter(([k, v]) => !(k === "message" && message) && k !== "description" && v != null)
          .map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v, null, 2) : v}`)
          .join("\n");
  const risky = typeof input.command === "string" && DESTRUCTIVE.test(input.command);
  // Unlocks the editor at once; the timer below brings the card back if the prompt is still up.
  /** @param {"allow" | "deny"} decision */
  function decide(decision) {
    const id = selectedId.value;
    if (!id) return;
    deciding.value = id;
    // Deny resumes the turn too: Claude goes on with the refusal.
    setUnblockOverlay(id);
    // The tool this card shows: the bridge refuses if another one is waiting now.
    void action(id, "decision", { decision, toolUseId: approval.tool_use_id }).then((ok) => {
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
      ${risky && html`<div class="warning">Potentially destructive. Review the command.</div>`}
      <div class="approve-btns">
        <button class="btn-deny" onClick=${() => decide("deny")}>Deny</button>
        <button class="btn-allow" onClick=${() => decide("allow")}>Allow</button>
      </div>
    </section>
  `;
}

// Optional, so the composer and any native decision stay in place.
/** @param {{ current: import("../../types").PendingHandoff | undefined, sessionId: string }} props */
export function HandoffCard({ current, sessionId }) {
  // The server claims the offer before it starts Claude, so a push can clear `current` while we
  // still wait for the new pane to register.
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
      sessionId,
      "handoff",
      { offerId: offer.id, decision },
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

// A Claude Code dialog covering the input box (docs/questions-and-dialogs.md). The label rides
// along so the bridge refuses if the dialog changed underneath.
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
    void action(id, "dialog", { ...body, text: dialog.text }).then((ok) => {
      if (ok) return;
      clear();
      void refreshTranscript(); // a refused card is stale or gone: show the dialog up now
    });
    setTimeout(clear, 5000);
  }
  // A prompt taller than the pane has its header (the title) off screen.
  const [title, ...rest] = dialog.clipped ? ["… its top is off the terminal screen", ...dialog.text] : dialog.text;
  // A permission prompt raised by a subagent lands here with its command among the lines.
  const risky = rest.some((line) => DESTRUCTIVE.test(line));
  return html`
    <section class="decision dialog">
      <${DecisionHeading} label="Dialog on the terminal" title=${title ?? ""} />
      ${rest.length > 0 && html`<div class="dialog-text">${rest.map((line) => html`<div>${line}</div>`)}</div>`}
      ${risky && html`<div class="warning">Potentially destructive. Review the command.</div>`}
      ${dialog.options.map(
        (label, i) => html`
          <button class="opt" key=${i} onClick=${() => post({ option: i, label })}>
            <span class="opt-key" aria-hidden="true">${i + 1}</span>
            <span class="opt-copy"><span class="opt-label">${label}</span></span>
          </button>
        `,
      )}
      <button class="chat-about" onClick=${() => post({ dismiss: true })}>Dismiss (Esc)</button>
    </section>
  `;
}
