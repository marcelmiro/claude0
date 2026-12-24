/**
 * Rounds up throughout: a wake never reads as closer than it is, and "0m" shows only once it is
 * due.
 * @param {number} until
 * @param {number} now
 * @returns {string}
 */
export function formatWakeIn(until, now) {
  const m = Math.max(0, Math.ceil((until - now) / 60_000));
  if (m < 60) return `${m}m`;
  const h = Math.ceil(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.ceil(h / 24)}d`;
}
