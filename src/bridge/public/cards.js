import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { formatWakeAbs } from "/wake-abs.js";
import { editedPath, inWords, mayI, relPath } from "/tool-label.js";
import { html, md } from "./markup.js";
import { clarifying, composerPrefill, deciding, decidingDialog, decidingQuestion, selectedId, sessions, transcript } from "./state.js";
import { dialogSig } from "./transcript.js";
import { flashError, notify } from "./feedback.js";
import { clearStatusOverlay, refreshSessionsSoon, refreshTranscript, refreshTranscriptSoon, setUnblockOverlay } from "./data.js";
import { postVerb } from "./request.js";
import { action, allowSnooze } from "./actions.js";
import { keyHoldProps } from "./hold.js";
import { risksOf } from "./risks.js";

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
        flashError("question changed — refreshing");
        void refreshTranscript();
      } else {
        flashError(`${reply.code === "not-presented" ? "couldn't reach the prompt — check the Mac" : reply.reason}`);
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
        flashError("answer may not have landed — try again");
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
      flashError(`${reply.code === "not-presented" ? "question is busy on the desk — try again" : reply.reason}`);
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
        flashError("that may not have landed — try again");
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
  const hint = q.multiSelect ? (wizard ? "Choose any" : "Choose one or more") : "";
  const step1 = wizard && `${step + 1} of ${questions.length}`;
  return html`
    <section class=${`decision question${q.multiSelect ? " many" : ""}`}>
      <${DecisionHeading} label="Answer needed" hint=${[step1, hint].filter(Boolean).join(" · ")} title=${q.question} />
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
      <button class="chat-about" onClick=${chat}><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20l1-4L16.5 4.5a2.1 2.1 0 0 1 3 3L8 19z" /></svg>Answer in your own words…</button>
      ${
        (wizard || q.multiSelect) &&
        html`<div class="qnav">
          ${wizard && html`<button disabled=${step === 0} onClick=${() => setStep(step - 1)}>Back</button>`}
          ${
            last
              ? html`<button class="opt-submit" disabled=${!ready} onClick=${submit}>Submit</button>`
              : html`<button class="opt-submit" disabled=${pick == null} onClick=${() => setStep(step + 1)}>Next</button>`
          }
        </div>`
      }
    </section>
  `;
}

/** What it can break, and which files, in red over the names. @param {{ risks: import("./risks.js").Risk[], hold: string }} props `hold`: what to say once a key was let go too soon */
const Warning = ({ risks, hold }) =>
  html`<div class="warning">
    ${risks.map((r) => html`<div key=${r.does}>${r.does} ${r.to.length > 0 && html`<code>${r.to.slice(0, NAMED).join(", ")}</code>`}${r.to.length > NAMED && ` and ${r.to.length - NAMED} more`}</div>`)}
    ${hold && html`<div>${hold}</div>`}
  </div>`;
const NAMED = 3;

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

/**
 * One line of the command until it is opened: the one that makes it dangerous, else its first.
 * @param {{ command: string, onResize: () => void }} props
 */
function FoldedCommand({ command, onResize }) {
  const [open, setOpen] = useState(false);
  const [fits, setFits] = useState(false);
  const line = useRef(/** @type {HTMLPreElement | null} */ (null));
  useDecisionResize(open, onResize);
  const lines = command.trim().split("\n");
  const first = (lines.find((l) => risksOf(l).length) ?? lines[0] ?? "").trim();
  useLayoutEffect(() => {
    if (line.current) setFits(lines.length === 1 && line.current.scrollWidth <= line.current.clientWidth);
  }, [command, open]);
  const whole = open || fits;
  return html`<div class=${`snippet${whole ? " open" : ""}`}>
    ${
      whole
        ? html`<div class="listing">
          <pre ref=${open ? null : line}><code>${shellLine(lines[0] ?? "")}${command.trim().slice(lines[0]?.length ?? 0)}</code></pre>
          ${open && html`<button class="unfold up" aria-expanded="true" aria-label="Show one line of it" onClick=${() => setOpen(false)}></button>`}
        </div>`
        : html`<button class="listing" aria-expanded="false" aria-label="Show the whole command" onClick=${() => setOpen(true)}>
          <pre ref=${line}><code>${shellLine(first)}</code></pre><span class="unfold"></span>
        </button>`
    }
  </div>`;
}

/** @param {{ approval: import("../../types").ApprovalCard, onResize: () => void }} props */
export function ApprovalCard({ approval, onResize }) {
  const input = approval.input || {};
  // Set for a snooze-self call: the bridge parses the command.
  const snooze = approval.snooze;
  const own = !snooze && !approval.tool.startsWith("mcp__"); // only of Claude's own tools is it known which input matters
  const command = own && typeof input.command === "string" ? input.command : "";
  const path = own ? relPath(editedPath(input), transcript.value?.cwd) : "";
  const plan = own && typeof input.plan === "string" ? input.plan : "";
  // Any other tool shows what it was given, whole: leaving some out would hide what a write sends, and a null may clear a field. Text
  // stays as it is: a `message` is Slack's markdown, not ours.
  const args =
    command || path || plan || snooze
      ? []
      : Object.entries(input).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v, null, 2)]);
  const risks = typeof input.command === "string" ? risksOf(input.command) : [];
  const risky = risks.length > 0;
  const [said, setSaid] = useState(false);
  // Unlocks the editor at once; the timer below brings the card back if the prompt is still up.
  /** @param {"allow" | "deny"} decision */
  function decide(decision) {
    const id = selectedId.value;
    if (!id) return;
    const mine = { id, toolUseId: approval.tool_use_id };
    deciding.value = mine;
    // Deny resumes the turn too: Claude goes on with the refusal.
    setUnblockOverlay(id);
    const row = sessions.value.find((s) => s.id === id);
    // The tool this card shows: the bridge refuses if another one is waiting now.
    const sent =
      snooze && decision === "allow" && row
        ? allowSnooze(row, approval.tool_use_id)
        : action(id, "decision", { decision, toolUseId: approval.tool_use_id });
    void sent.then((ok) => {
      if (!ok) {
        clearStatusOverlay(id);
        if (deciding.value === mine) deciding.value = null;
        void refreshTranscript(); // a refused card is stale or gone: show what is up now
      }
    });
    setTimeout(() => {
      if (deciding.value === mine) deciding.value = null;
    }, 5000);
  }
  const title = snooze ? `Snooze until ${formatWakeAbs(snooze.until, Date.now())}?` : mayI(approval.tool, input);
  return html`
    <section class="decision approval">
      <${DecisionHeading} label="Approval needed" title=${title} />
      ${(snooze || path) && html`<div class="dialog-text">${snooze ? snooze.reason : path}</div>`}
      ${risky && html`<${Warning} risks=${risks} hold=${said && "Hold Y until it fills."} />`}
      ${command && html`<${FoldedCommand} key=${command} command=${command} onResize=${onResize} />`}
      ${plan && html`<div class="approve-plan md" dangerouslySetInnerHTML=${{ __html: md(plan) }}></div>`}
      ${args.map(([k = "", v = ""]) => html`<div class=${`given${v.length > 48 || v.includes("\n") ? " long" : ""}`} key=${k}><span>${inWords(k)}</span><div>${v}</div></div>`)}
      <div class="approve-btns">
        <button class="btn-deny" onClick=${() => decide("deny")}>Deny<kbd>N</kbd></button>
        <button class="btn-allow" ...${keyHoldProps(
          risky,
          () => decide("allow"),
          () => setSaid(true),
        )}>Allow<kbd>Y</kbd></button>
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
  return html`<section class="handoff">
    <${DecisionHeading} label="Approval needed" title=${`Start a session for “${offer.task}”?`} />
    <div class="dialog-text">In ${offer.repo}. ${offer.handback ? "It reports back here when it is done." : "It doesn’t report back here."}</div>
    <div class="approve-btns">
      <button class="btn-deny" disabled=${!!busy} onClick=${() => decide("decline")}>${busy === "decline" ? "Declining…" : "Decline"}<kbd>N</kbd></button>
      <button class="btn-allow" disabled=${!!busy} onClick=${() => decide("approve")}>${busy === "approve" ? "Starting…" : "Start"}<kbd>Y</kbd></button>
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
  // A prompt taller than the pane has its header (the title) off screen: what it asks last is the title then.
  const [title, ...rest] = dialog.clipped ? [dialog.text.at(-1), ...dialog.text.slice(0, -1)] : dialog.text;
  // A permission prompt raised by a subagent lands here with its command among the lines.
  const risks = risksOf(rest.join("\n"));
  const risky = risks.length > 0;
  const [said, setSaid] = useState(false);
  // Claude Code explains its cache; what it comes to is one line.
  const model = dialog.switchTo;
  if (model)
    return html`
      <section class="decision dialog">
        <${DecisionHeading} label="Answer needed" title=${`Switch to ${model}?`} />
        <div class="dialog-text">Claude reads the whole conversation again, so its next reply is slower and uses more of your limit.</div>
        <div class="approve-btns">
          <button class="btn-deny" onClick=${() => post({ option: 1, label: dialog.options[1] ?? "" })}>Don’t switch<kbd>N</kbd></button>
          <button class="btn-allow" onClick=${() => post({ option: 0, label: dialog.options[0] ?? "" })}>Switch<kbd>Y</kbd></button>
        </div>
      </section>
    `;
  return html`
    <section class="decision dialog">
      <${DecisionHeading} label="Answer needed" title=${title ?? ""} />
      ${dialog.clipped && html`<div class="dialog-text">The start doesn't fit Claude's terminal, so this is the rest of it.</div>`}
      ${rest.length > 0 && html`<div class="dialog-text">${rest.map((line) => html`<div>${line}</div>`)}</div>`}
      ${risky && html`<${Warning} risks=${risks} hold=${said && "Hold its number until it fills."} />`}
      ${dialog.options.map(
        (label, i) => html`
          <button class="opt" key=${i} ...${keyHoldProps(
            risky && !/^no\b/i.test(label),
            () => post({ option: i, label }),
            () => setSaid(true),
          )}>
            <span class="opt-key" aria-hidden="true">${i + 1}</span>
            <span class="opt-copy"><span class="opt-label">${label}</span></span>
          </button>
        `,
      )}
      ${!dialog.options.some((label) => /^no\b/i.test(label)) && html`<button class="chat-about" onClick=${() => post({ dismiss: true })}>Dismiss</button>`}
    </section>
  `;
}
