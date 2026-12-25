/** What was sent from the phone, or waits in Claude's queue, and isn't a turn in the thread yet. */
import { isCompactCommand, landedSends, sendKey, withBangPrefix } from "/sync.js";
import { stripAttachmentPrefix } from "/message-text.js";
import { html } from "./markup.js";
import { lightbox, pendingImageSends, pendingSends, sendOrder, sentBangs } from "./state.js";
import { bangKey, commandBody, isSlashCommand, sendLanded } from "./transcript.js";
import { lpProps, lpStartCopyOnly } from "./press.js";
import { RunningTag, SendingTag } from "./waiting.js";

const caption = (/** @type {string} */ text) => stripAttachmentPrefix(text).trim();
const captionKey = (/** @type {string} */ text) => sendKey(caption(text));

/**
 * @param {import("../../types").TranscriptPayload | null} t
 * @param {import("../../types").SessionRow["status"] | ""} status
 * @param {import("../../types").TranscriptPayload["turns"]} turns the ones on screen
 */
export function outgoingSends(t, status, turns) {
  // On an idle session a surviving queue entry is a stale leftover, not something about to run.
  const queued = t && (status === "running" || status === "waiting") ? withBangPrefix(t.queuedPending || [], sentBangs) : [];
  // applyTranscript sets the transcript before it drops the bubble from pendingSends, so without this
  // a just-sent message shows twice for a render. From the turns on screen, so a rewound-then-resent
  // message still shows as a pending bubble.
  const landed = landedSends(turns);
  // Queue entries count as landed: the queued bubble shows them.
  const queuedTexts = new Set(queued.map(sendKey));
  const hasLanded = (/** @type {string} */ key, /** @type {number} */ after) =>
    queuedTexts.has(sendKey(key)) || sendLanded(landed, key, after);
  // Claude queues an attachment send with its `[Image #N]`/`[File: …]` markers; the optimistic bubble
  // holds only the caption and the images. While queued, that bubble takes the queued look and the
  // queue entry isn't drawn.
  const imageSends = pendingImageSends.value.filter((e) => !sendLanded(landed, caption(e.text), e.after));
  const imageCaptions = new Set(imageSends.map((e) => captionKey(e.text)));
  const queuedCaptions = new Set(queued.filter((q) => stripAttachmentPrefix(q) !== q).map(captionKey));
  const queuedShown = queued.filter((q) => stripAttachmentPrefix(q) === q || !imageCaptions.has(captionKey(q)));
  const compact = pendingSends.value.find((p) => isCompactCommand(p.text) && !p.queued && !hasLanded(p.text.trim(), p.after));
  return {
    /** The queue entries no bubble of ours stands for. */
    queued: queuedShown,
    texts: pendingSends.value.filter((p) => p !== compact && !hasLanded(bangKey(p.text), p.after)),
    images: imageSends,
    /** A `/compact` on its way: the thread's compaction row stands for it. */
    compact,
    /** The attachment send with this text waits in Claude's queue. @param {string} text */
    captionQueued: (text) => queuedCaptions.has(captionKey(text)),
    /** A send reported as failed that got there after all. @param {import("./failed-sends.js").FailedSend} m */
    arrived: (m) =>
      m.items.length ? queuedCaptions.has(captionKey(m.text)) || hasLanded(caption(m.text), m.after) : hasLanded(bangKey(m.text), m.after),
  };
}

/** @param {{ sends: ReturnType<typeof outgoingSends> }} props */
export function Outgoing({ sends }) {
  return html`
    ${[
      // One list in send order (`sendOrder`): during a compaction a prompt stays an optimistic
      // bubble while a `!cmd` sent after it reaches the server queue, and two lists would show
      // them in the wrong order. Entries sent from elsewhere sort first.
      ...sends.queued.map((text, i) => ({
        at: sendOrder.get(bangKey(text)) || 0,
        el: text.trim().startsWith("!")
          ? html`<div
            class="bang-cmd queued"
            key=${`q${i}`}
            ...${lpProps(lpStartCopyOnly(text))}
          >
            <span class="glyph">!</span>${text.trim().slice(1)}
            <div class="queuedtag">queued</div>
          </div>`
          : html`<div
            class="bubble user queued"
            key=${`q${i}`}
            ...${lpProps(lpStartCopyOnly(text))}
          >
            ${isSlashCommand(text) ? commandBody(text) : text}
            <div class="queuedtag">queued</div>
          </div>`,
      })),
      ...sends.texts.map(({ text, queued, deliveredAt, sentAt, ackMs }, i) => ({
        at: sendOrder.get(bangKey(text)) || Infinity,
        el:
          // `deliveredAt`: running. `ackMs`: the bridge confirmed the prompt reached the pane.
          text.trim().startsWith("!")
            ? html`<div
              class=${`bang-cmd ${queued ? "queued" : deliveredAt ? "running" : "pending"}`}
              key=${`p${i}`}
              ...${lpProps(lpStartCopyOnly(text))}
            >
              <span class="glyph">!</span>${text.trim().slice(1)}
              ${
                queued
                  ? html`<div class="queuedtag">queued</div>`
                  : deliveredAt
                    ? html`<${RunningTag} since=${deliveredAt} />`
                    : html`<${SendingTag} since=${sentAt} />`
              }
            </div>`
            : html`<div
              class=${`bubble user ${queued ? "queued" : deliveredAt || ackMs != null ? "" : "pending"}`}
              key=${`p${i}`}
              ...${lpProps(lpStartCopyOnly(text))}
            >${isSlashCommand(text) ? commandBody(text) : text}${
              queued ? html`<div class="queuedtag">queued</div>` : !deliveredAt && ackMs == null && html`<${SendingTag} since=${sentAt} />`
            }</div>`,
      })),
    ]
      .sort((x, y) => x.at - y.at)
      .map((x) => x.el)}
    ${sends.images.map(
      // Laid out like the landed turn (Turn).
      (entry, i) => {
        const words = caption(entry.text);
        const isQueued = sends.captionQueued(entry.text);
        const tag = isQueued ? html`<div class="queuedtag">queued</div>` : html`<${SendingTag} />`;
        return html`<div class=${`turn ${isQueued ? "" : "sending"}`} key=${`pi${i}`}>
          ${entry.urls.map((u) => html`<div class="himg" key=${u}><img src=${u} alt="image" onClick=${() => (lightbox.value = { src: u })} /></div>`)}
          ${(entry.files || []).map((n) => html`<div class="imgmark" key=${n}>📎 ${n}</div>`)}
          ${
            words
              ? html`<div class=${`bubble user ${isQueued ? "queued" : ""}`} ...${lpProps(lpStartCopyOnly(entry.text))}>${words}${tag}</div>`
              : html`<div class=${isQueued ? "queued" : ""}>${tag}</div>`
          }
        </div>`;
      },
    )}
  `;
}
