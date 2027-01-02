import { isRecord, parseJson, str } from "./parse";

/** A page keeps the build it loaded until it reloads. It reports it each time its stream connects. */
interface PageOpen {
  device: string;
  /** Null from a page older than the report. */
  build: string | null;
  /** Such as "iPhone app" or "Mac tab". */
  name: string | null;
}

const TAG = "page-open:";

/** The bridge's log line for one connect. `push`: the page's notification permission, for reading there. */
export function pageOpenLine({ device, build, name }: PageOpen, push: string | null): string {
  return `${TAG} ${JSON.stringify({ device, build: build?.slice(0, 40), name: name?.slice(0, 40), push: push?.slice(0, 40) })}`;
}

/** Each device's last connect in a `journalctl -o short-unix` log, newest first. `at` is epoch ms. */
export function lastPageOpens(log: string): (PageOpen & { at: number })[] {
  const last = new Map<string, PageOpen & { at: number }>();
  for (const line of log.split("\n")) {
    const at = Number(line.split(" ", 1)[0]) * 1000;
    const start = line.indexOf(TAG);
    const entry = start < 0 ? null : parseJson(line.slice(start + TAG.length));
    const device = isRecord(entry) ? str(entry.device) : undefined;
    if (!isRecord(entry) || !device || !at) continue;
    last.set(device, { device, build: str(entry.build) ?? null, name: str(entry.name) ?? null, at });
  }
  return [...last.values()].sort((a, b) => b.at - a.at);
}
