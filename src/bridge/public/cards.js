// Session questions, approvals, optional handoffs and terminal dialogs.
import { useState } from "preact/hooks";
import { formatWakeAbs } from "/wake-abs.js";
import { html } from "./markup.js";
import { clarifying, composerPrefill, deciding, decidingDialog, decidingQuestion, selectedId } from "./state.js";
import { dialogSig, editedPath } from "./transcript.js";
import { NO_RESPONSE } from "./net.js";
import { flashError, flashNotice } from "./feedback.js";
import { clearStatusOverlay, refreshSessionsSoon, refreshTranscript, refreshTranscriptSoon, setUnblockOverlay } from "./data.js";
import { action } from "./actions.js";

// The server's /answer takes one selection PER QUESTION (a prompt may carry several):
// each entry is a number (single-select) or number[] (multi-select), in question order.
export function QuestionCard({ questions, toolUseId }) {
  // Optimistic: drop the card the instant an option is tapped — the composer takes the
  // dock immediately instead of waiting out the POST + transcript refetch. Reverts with
  // a bespoke message on failure. Raw fetch (not action(), which auto-flashes the raw
  // reason code). After a SUCCESSFUL answer there is no idle transcript poll and a
  // swallowed answer produces no SSE event, so a verify timer drives the refetch: if
  // the SAME question is still open ~8s after the server accepted, the answer didn't
  // land — re-show the card so the user can retry, instead of hiding it forever.
  // (The old blind 5s timer re-showed the card during ordinarily-slow successful
  // resolutions, inviting the double-tap this replaced.)
  const post = (selections) => {
    const id = selectedId.value;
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
      body: JSON.stringify({ selections, toolUseId }),
    })
      .then((r) => r.json().catch(() => ({})))
      .then((d) => {
        if (!active()) return; // reconciled or superseded while the POST was in flight
        if (d && d.ok) {
          refreshTranscriptSoon();
          refreshSessionsSoon();
          setTimeout(() => {
            if (!active()) return;
            if (selectedId.value !== id) return (decidingQuestion.value = null); // left the session
            refreshTranscript().then(() => {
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
            refreshTranscript();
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
    clarifying.value = id;
    composerPrefill.value = { text: "", sessionId: id }; // focus composer → raise keyboard
    const revert = (reason) => {
      flashError(`✗ ${reason}`);
      if (clarifying.value === id) clarifying.value = null;
    };
    fetch(`/sessions/${encodeURIComponent(id)}/clarify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    })
      .then((r) => r.json().catch(() => ({})))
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
          if (selectedId.value !== id) return (clarifying.value = null); // left the session
          refreshTranscript().then(() => {
            if (clarifying.value !== id) return; // the refetch reconciled it — deny landed
            clarifying.value = null;
            flashError("✗ chat about this may not have landed — try again");
          });
        }, 8000);
      })
      .catch(() => revert(NO_RESPONSE));
  };
  return html`
    <div class="qwrap">
      ${
        questions.length > 1
          ? html`<${MultiQuestionCard} questions=${questions} post=${post} />`
          : html`<${SingleQuestionCard} q=${questions[0]} post=${post} />`
      }
      <button class="chat-about" onClick=${chat}>💬 Chat about this</button>
    </div>
  `;
}

// Single question — multiSelect: accumulate a set + explicit Submit. single-select:
// tap an option to answer immediately. Options scroll in a capped card (#2).
function SingleQuestionCard({ q, post }) {
  const multi = q.multiSelect;
  const [sel, setSel] = useState(() => new Set());
  const toggle = (i) => {
    const next = new Set(sel);
    next.has(i) ? next.delete(i) : next.add(i);
    setSel(next);
  };
  return html`
    <div class="card alert qcard">
      <div class="who">question${multi ? " · select all that apply" : ""}</div>
      <div class="qtext">${q.question}</div>
      <div class="opts">
        ${q.options.map(
          (o, i) => html`
            <button
              class="opt ${multi && sel.has(i) ? "sel" : ""}"
              key=${i}
              onClick=${() => (multi ? toggle(i) : post([i]))}
            >
              <span class="opt-head">
                ${multi && html`<span class="opt-check">${sel.has(i) ? "☑" : "☐"}</span>`}
                <span class="opt-label">${o.label}</span>
              </span>
              ${o.description && html`<span class="opt-desc">${o.description}</span>`}
              ${o.preview && html`<pre class="opt-preview">${o.preview}</pre>`}
            </button>
          `,
        )}
      </div>
      ${
        multi &&
        html`<button
        class="opt-submit"
        disabled=${sel.size === 0}
        onClick=${() => post([[...sel].sort((a, b) => a - b)])}
      >
        Submit${sel.size ? ` (${sel.size})` : ""}
      </button>`
      }
    </div>
  `;
}

// Multi-question wizard — one question per screen, Back/Next, final Submit posts a
// per-question selection array. single-select = tap-to-select; multi-select = checkboxes.
// Submit needs every single-select answered (a multi-select may be left empty).
function MultiQuestionCard({ questions, post }) {
  const [step, setStep] = useState(0);
  // picks[i]: a number (single-select, null until chosen) or a Set (multi-select).
  const [picks, setPicks] = useState(() => questions.map((q) => (q.multiSelect ? new Set() : null)));
  const q = questions[step];
  const multi = q.multiSelect;
  const pick = picks[step];
  const last = step === questions.length - 1;

  const update = (next) => {
    const copy = picks.slice();
    copy[step] = next;
    setPicks(copy);
  };
  const toggle = (i) => {
    const next = new Set(pick);
    next.has(i) ? next.delete(i) : next.add(i);
    update(next);
  };
  const ready = questions.every((qq, i) => (qq.multiSelect ? true : picks[i] != null));
  const submit = () => post(questions.map((qq, i) => (qq.multiSelect ? [...picks[i]].sort((a, b) => a - b) : picks[i])));

  return html`
    <div class="card alert qcard">
      <div class="who">
        question ${step + 1} of ${questions.length}${multi ? " · select all that apply" : ""}
      </div>
      <div class="qtext">${q.question}</div>
      <div class="opts">
        ${q.options.map(
          (o, i) => html`
            <button
              class="opt ${multi ? (pick.has(i) ? "sel" : "") : pick === i ? "sel" : ""}"
              key=${i}
              onClick=${() => (multi ? toggle(i) : update(i))}
            >
              <span class="opt-head">
                ${
                  multi
                    ? html`<span class="opt-check">${pick.has(i) ? "☑" : "☐"}</span>`
                    : html`<span class="opt-check">${pick === i ? "◉" : "◯"}</span>`
                }
                <span class="opt-label">${o.label}</span>
              </span>
              ${o.description && html`<span class="opt-desc">${o.description}</span>`}
              ${o.preview && html`<pre class="opt-preview">${o.preview}</pre>`}
            </button>
          `,
        )}
      </div>
      <div class="qnav">
        <button class="opt-submit" disabled=${step === 0} onClick=${() => setStep(step - 1)}>
          Back
        </button>
        ${
          last
            ? html`<button class="opt-submit" disabled=${!ready} onClick=${submit}>Submit</button>`
            : html`<button class="opt-submit" onClick=${() => setStep(step + 1)}>Next</button>`
        }
      </div>
    </div>
  `;
}

// Commands that can lose data / escalate / hit the network — surfaced loudly so a
// remote, eyes-off approval isn't a same-looking tap as a harmless one.
const DESTRUCTIVE =
  /\b(rm\s+-[a-z]*[rf]|rmdir|git\s+(push|reset|clean)|sudo|dd\b|mkfs|chmod\s+-R|chown\s+-R|truncate|shutdown|reboot|kill(all)?)\b|>\s*\/|:\(\)\s*\{/;

export function ApprovalCard({ approval }) {
  const input = approval.input || {};
  // A snooze-self call reads as its wake time and prompt (the bridge parses the command).
  const snooze = approval.snooze;
  const detail = snooze ? "" : input.command || editedPath(input);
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
  // Optimistic: clear the card on tap (Allow flips the dock to the running tool / composer
  // instantly); revert on failure, safety-timeout if the prompt somehow stays up.
  function decide(decision) {
    const id = selectedId.value;
    deciding.value = id;
    // Allow unblocks the tool — the turn resumes running; the overlay says so now
    // rather than after the server's recompute. (Deny also resumes: Claude continues
    // the turn with the refusal.)
    setUnblockOverlay(id);
    // The tool this card shows: the bridge refuses if another one is waiting now.
    action(`/sessions/${encodeURIComponent(id)}/decision`, { decision, toolUseId: approval.tool_use_id }).then((ok) => {
      if (!ok) {
        clearStatusOverlay(id);
        if (deciding.value === id) deciding.value = null;
        refreshTranscript(); // a refused card is stale or gone: show what is up now
      }
    });
    setTimeout(() => {
      if (deciding.value === id) deciding.value = null;
    }, 5000);
  }
  return html`
    <div class="card alert acard">
      <div class="who ${risky ? "danger" : ""}">approve · ${approval.tool}</div>
      ${input.description && html`<div class="approve-desc">${input.description}</div>`}
      ${detail && html`<pre class=${risky ? "cmd-danger" : ""}>${detail}</pre>`}
      ${snooze && html`<div class="approve-snooze">snooze until ${formatWakeAbs(snooze.until, Date.now())}</div><pre>${snooze.reason}</pre>`}
      ${args && html`<pre>${args}</pre>`}
      ${message && html`<div class="approve-msg">${message}</div>`}
      ${risky && html`<div class="risk-tag">⚠ destructive — review carefully</div>`}
      <div class="approve-btns">
        <button class="btn-deny" onClick=${() => decide("deny")}>Deny</button>
        <button class="btn-allow" onClick=${() => decide("allow")}>Allow</button>
      </div>
    </div>
  `;
}

// A handoff is optional. Leave the composer and any native decision in place.
export function HandoffCard({ current, sessionId }) {
  // The server claims the offer before starting Claude. A push can clear
  // current while we're still waiting for the new pane to register.
  const [pending, setPending] = useState(null);
  const [handled, setHandled] = useState(null);
  const offer = pending?.offer || (current?.id !== handled && current);
  if (!offer) return null;
  const busy = pending?.decision;
  async function decide(decision) {
    if (busy) return;
    setPending({ offer, decision });
    const result = await action(`/sessions/${encodeURIComponent(sessionId)}/handoff`, { offerId: offer.id, decision });
    setPending(null);
    if (!result) {
      refreshSessionsSoon();
    } else {
      setHandled(offer.id);
      if (sessionId === selectedId.value) flashNotice(result.sessionId ? "Handoff started in a linked session" : "Handoff declined");
    }
  }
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
export function DialogCard({ dialog }) {
  function post(body) {
    const pin = { id: selectedId.value, sig: dialogSig(dialog) };
    decidingDialog.value = pin;
    const clear = () => {
      if (decidingDialog.value === pin) decidingDialog.value = null;
    };
    action(`/sessions/${encodeURIComponent(pin.id)}/dialog`, { ...body, text: dialog.text }).then((ok) => {
      if (ok) return;
      clear();
      refreshTranscript(); // a refused card is stale or gone: show the dialog up now
    });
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
