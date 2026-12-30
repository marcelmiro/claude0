// PROTOTYPE (branch prototype/wide-screens): going on to the next session on the iPhone, by a tap in
// the header or by pulling its page in from the right.
import { useLayoutEffect, useRef } from "preact/hooks";
import { html } from "./markup.js";
import { goOn, heldTranscript } from "./data.js";
import { attentionSessions, listTitle, upNext } from "./session-format.js";
import { selectedId } from "./state.js";
import { dialogSig, isPromptTurn } from "./transcript.js";
import { openingBounds, placeOf } from "./reading-position.js";
import { liveOwned } from "./exchanges.js";
import { ApprovalCard, DialogCard, QuestionCard } from "./cards.js";
import { Thread } from "./report.js";
import { PrNumber } from "./pr.js";
import { CB_ICONS } from "./composer-button.js";

const NEXT = html`<svg width="8" height="13" viewBox="0 0 8 13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1.5 1.5l5 5-5 5" /></svg>`;

/** Its number is how many others have something new. */
export function Onward() {
  if (!upNext()) return null;
  const n = attentionSessions().filter((s) => s.id !== selectedId.value).length;
  return html`<button class=${`onward${n ? " new" : ""}`} onClick=${() => goOn()} aria-label=${n ? `Next session, ${n} with something new` : "Next session"}>${n > 0 && html`<span>${n}</span>`}${NEXT}</button>`;
}

/** For `Pages`. */
export function onward() {
  const s = upNext();
  return s && { view: html`<${NextPage} s=${s} key=${s.id} />`, go: () => goOn(s) };
}

const EXCHANGES = 2; // the last ones: more than a screen, and drawn within a frame
const none = () => {};

/**
 * The next session's page as a finger pulls it in, before it is open. Drawn from the copy held of its
 * thread, so the page that takes its place looks the same.
 * @param {{ s: import("../../types").SessionRow }} props
 */
function NextPage({ s }) {
  const ref = useRef(/** @type {HTMLDivElement | null} */ (null));
  const t = heldTranscript(s.id);
  const turns = t?.turns ?? [];
  const items = turns.map((turn, i) => ({ turn, i }));
  const from = items.filter(({ turn }) => isPromptTurn(turn)).at(-EXCHANGES)?.i ?? 0;
  const questions = t?.openQuestions ?? (t?.openQuestion ? [t.openQuestion] : null);
  const asked = !!questions || !!t?.approval;
  const card = questions
    ? html`<${QuestionCard} questions=${questions} toolUseId=${t?.pendingTool?.toolUseId} onResize=${none} />`
    : t?.approval
      ? html`<${ApprovalCard} approval=${t.approval} onResize=${none} />`
      : t?.dialog && html`<${DialogCard} dialog=${t.dialog} key=${dialogSig(t.dialog)} />`;
  const live = liveOwned(
    turns,
    { status: s.status, asked, dialog: !!t?.dialog, compacting: false, sending: false, pendingId: t?.pendingTool?.toolUseId },
    isPromptTurn,
  );
  // Where it will open: at its card, in the reply being read when it was left, an unread reply at its start, anything else at its end.
  useLayoutEffect(() => {
    const el = ref.current;
    if (el) el.scrollTop = (!card && openingBounds(el, s.unread, placeOf(s.id))?.start) || el.scrollHeight;
  });
  return html`<div class="screen detail">
    <div class="navbar">
      <span class="iconbtn backbtn">‹</span>
      <div class="navtitle">
        <div class="navline"><span class="navname">${listTitle(s)}</span></div>
        <div class="navsub"><span class="navrepo">${s.repo === "~" ? "home" : s.repo}</span><${PrNumber} sid=${s.id} /></div>
      </div>
    </div>
    <div class="scroll thread" ref=${ref}>
      <div class="turnlist">
        <${Thread} items=${items.slice(from)} live=${live} beforeLive=${null} needsYou=${!!card} upBy=${new Map()} editAfter=${[]} partial=${true} searchHit=${null} background=${null} />
      </div>
      ${card}
    </div>
    ${card ? html`<div class="dock bare"></div>` : html`<div class="dock"><div class="dock-inner"><div class="composerwrap"><div class="composer"><div class="field"></div><div class="cbwrap"><span class="cbtn grip">${CB_ICONS.mic}</span></div></div></div></div></div>`}
  </div>`;
}
