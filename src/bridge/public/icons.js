// The app's icons, each drawn once, on 24 by 24: as text for what draws by hand (press-menu.js), as `Icon` for the rest.
import { html } from "./markup.js";

const DOC = '<path d="M13.5 3.5H7A1.5 1.5 0 0 0 5.5 5v14A1.5 1.5 0 0 0 7 20.5h10a1.5 1.5 0 0 0 1.5-1.5V8.5z"/>';
/** @type {Record<string, string>} */
export const ICONS = {
  restore: '<path d="M9 5.5L4.5 10 9 14.5M4.5 10H15a4.5 4.5 0 0 1 0 9h-3.5"/>',
  archive:
    '<rect x="3.5" y="4.5" width="17" height="4.5" rx="1.2"/><path d="M5 9v9a1.5 1.5 0 0 0 1.5 1.5h11A1.5 1.5 0 0 0 19 18V9M10 13h4"/>',
  snooze: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  block: '<path d="M7 3.5h10M7 20.5h10M8 3.5v3c0 2.6 4 3.2 4 5.5s-4 2.9-4 5.5v3M16 3.5v3c0 2.6-4 3.2-4 5.5s4 2.9 4 5.5v3"/>',
  fork: '<circle cx="7" cy="5.5" r="2"/><circle cx="17" cy="5.5" r="2"/><circle cx="12" cy="18.5" r="2"/><path d="M7 7.5V9a3 3 0 0 0 3 3h4a3 3 0 0 0 3-3V7.5M12 12v4.5"/>',
  files: DOC + '<path d="M12 8.5v5M9.5 11h5M9.5 16.5h5"/>',
  find: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/>',
  work: '<path d="M3.5 12h4l2.5-6.5 4.5 13 2.5-6.5h3.5"/>',
  model: '<path d="M4.5 8h8M17.5 8h2M4.5 16h2M11.5 16h8"/><circle cx="15" cy="8" r="2.5"/><circle cx="9" cy="16" r="2.5"/>',
  copy: '<rect x="8.5" y="8.5" width="11" height="11" rx="2"/><path d="M15.5 8.5V6A1.5 1.5 0 0 0 14 4.5H6A1.5 1.5 0 0 0 4.5 6v8A1.5 1.5 0 0 0 6 15.5h2.5"/>',
  rewind: '<path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3L4.5 9M4.5 4.5V9H9"/>',
  "rewind-files": DOC + '<path d="M11 10.5l-2 2 2 2M9 12.5h4a2 2 0 0 1 0 4h-1"/>',
  again: '<path d="M12 19V5M6 11l6-6 6 6"/>',
  edit: '<path d="M4.5 19.5l1-4L16 5a1.8 1.8 0 0 1 2.5 0l.5.5a1.8 1.8 0 0 1 0 2.5L8.5 18.5z"/>',
  pr: '<circle cx="6" cy="6" r="2.3"/><circle cx="6" cy="18" r="2.3"/><circle cx="18" cy="18" r="2.3"/><path d="M6 8.3v7.4M18 15.7V10a3 3 0 0 0-3-3h-4M13.5 4.5L11 7l2.5 2.5"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  back: '<path d="M14.5 5.5L8 12l6.5 6.5"/>',
  more: '<path d="M9 5.5l6.5 6.5L9 18.5"/>',
  remove: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>',
};

/** @param {{ name: string, size?: number, stroke?: number, cls?: string }} props */
export const Icon = ({ name, size, stroke = 1.7, cls }) =>
  html`<svg class=${cls} width=${size} height=${size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width=${stroke} stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" dangerouslySetInnerHTML=${{ __html: ICONS[name] ?? "" }} />`;
