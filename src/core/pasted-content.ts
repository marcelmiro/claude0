/**
 * Claude Code (seen in 2.1.330) wraps a long paste in a user prompt like this, and reads a long portkey
 * send, typed in one burst, as a paste. Every reader that shows or matches prompt text must unwrap it, or
 * the phone's optimistic bubble never matches the landed turn and stays pending forever.
 */
const PASTED = /\n*<pasted_content id="([^"]*)">\n?([\s\S]*?)\n?<\/pasted_content id="\1">\n*/g;

export function unwrapPastedContent(text: string): string {
  if (!text.includes("<pasted_content")) return text;
  return text.replace(PASTED, "\n\n$2\n\n").trim();
}
