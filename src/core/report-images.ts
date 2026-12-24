import { randomBytes } from "node:crypto";
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { PATHS } from "./config";
import { bridgePort, portkeyOrigin, probe } from "./doctor";
import { isValidSessionId } from "./last-turn";
import { REPORT_ID } from "../bridge/public/report-parts.js";
import type { ReportImage } from "../types";
import { has, isRecord } from "./parse";
import { traceCatch } from "./debug";

const DIR = `${PATHS.dir}/reports`;
const RETENTION = 90 * 86_400_000;

interface Report {
  sessionId: string;
  url: string;
  images: ReportImage[];
}

/** A `report.json` as `saveReport` wrote it, or null: an image that doesn't parse would shift the numbering of the rest. */
function parseReport(v: unknown): Report | null {
  if (!isRecord(v) || !has(v, "sessionId", "string") || !has(v, "url", "string") || !Array.isArray(v.images)) return null;
  const images: ReportImage[] = [];
  for (const i of v.images) {
    if (!isRecord(i) || !has(i, "width", "number") || !has(i, "height", "number") || !has(i, "type", "string")) return null;
    images.push({ width: i.width, height: i.height, type: i.type });
  }
  return { sessionId: v.sessionId, url: v.url, images };
}

async function saveImage(path: string, dest: string) {
  const file = Bun.file(path);
  if (!(await file.stat()).isFile() || file.size > 16 * 1024 * 1024) throw new Error("Expected an image file up to 16 MiB");
  const bytes = await file.bytes();
  const image = new Bun.Image(bytes);
  const { width, height, format } = await image.metadata();
  if (!["png", "jpeg", "webp"].includes(format) || width * height > 32_000_000) {
    throw new Error("Expected a PNG, JPEG or WebP up to 32 megapixels");
  }
  // Metadata alone accepts truncated screenshots. Decode once here, off the bridge, and preserve the original bytes.
  await image.png().bytes();
  await writeFile(dest, bytes, { mode: 0o600, flag: "wx" });
  return { width, height, type: `image/${format}` };
}

const USAGE = "Usage: c0 image FILE [FILE ...] (up to 12 images)";

export async function saveReport(sessionId: string, origin: string, paths: string[]) {
  if (!isValidSessionId(sessionId)) throw new Error("Run c0 image in a Claude Code session");
  if (!paths.length || paths.length > 12) throw new Error(USAGE);
  const id = randomBytes(16).toString("base64url");
  const dir = `${DIR}/${id}`;
  await mkdir(DIR, { recursive: true, mode: 0o700 });
  await mkdir(dir, { mode: 0o700 });
  try {
    const report: Report = { sessionId, url: `${origin}/?r=${id}`, images: [] };
    for (const path of paths) report.images.push(await saveImage(path, `${dir}/${report.images.length + 1}`));
    await writeFile(`${dir}/report.json`, JSON.stringify(report), { mode: 0o600 });
    return { id, url: report.url };
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

export async function readReport(id: string): Promise<Report | null> {
  if (!REPORT_ID.test(id)) return null;
  try {
    const file = Bun.file(`${DIR}/${id}/report.json`);
    if (Date.now() - file.lastModified >= RETENTION) return null;
    return parseReport(await file.json());
  } catch (err) {
    traceCatch(err);
    return null;
  }
}

export async function reportImage(id: string, n: number) {
  const image = (await readReport(id))?.images[n - 1];
  if (!image) return null;
  const file = Bun.file(`${DIR}/${id}/${n}`);
  return (await file.exists()) ? { file, type: image.type } : null;
}

export async function pruneReports() {
  const now = Date.now();
  for (const dir of await readdir(DIR, { withFileTypes: true }).catch((err: unknown) => {
    traceCatch(err);
    return [];
  })) {
    if (!dir.isDirectory() || !REPORT_ID.test(dir.name)) continue;
    const path = `${DIR}/${dir.name}`;
    try {
      if (now - (await stat(path)).mtimeMs >= RETENTION) await rm(path, { recursive: true, force: true });
    } catch (error) {
      traceCatch(error);
      console.error("report cleanup failed", error);
    }
  }
}

export async function publishImages(paths: string[]) {
  if (paths.some((p) => p.startsWith("-"))) throw new Error(USAGE);
  const sessionId = process.env.CLAUDE_CODE_SESSION_ID;
  if (!sessionId) throw new Error("Run c0 image in a Claude Code session");
  const port = await bridgePort(homedir());
  const origin = portkeyOrigin((await probe(["tailscale", "serve", "status", "--json"])).out, port);
  if (!origin) throw new Error("No private portkey address found. Run claude0 doctor.");
  const { id, url } = await saveReport(sessionId, origin, paths);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/reports/${id}?images`, { signal: AbortSignal.timeout(3000) });
    if (!response.ok) throw new Error(`Bridge returned ${response.status} for the new report`);
  } catch (error) {
    await rm(`${DIR}/${id}`, { recursive: true, force: true });
    throw error;
  }
  console.log(
    "Caption each image on its own line, with a blank line around it, right after the sentence it illustrates: Figure N. label, numbered from 1 in file order. The label is plain text under 50 characters saying what the image shows and what sets it apart from the others (Before the fix, iPad, landscape); the prose around it explains. An uncaptioned image goes to the end. Then include this URL, the only link to these images, once as a bare paragraph in the final answer:",
  );
  console.log(url);
}
