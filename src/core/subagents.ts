/** A session's subagents: the list, and one's transcript. */
import { Glob } from "bun";
import { subagentStatus } from "./agent-status";
import { parseSubagentMeta } from "./claude-formats";
import { traceCatch } from "./debug";
import { jsonlLines } from "./jsonl-reader";
import { resolveTranscriptPaths } from "./last-turn";
import { slimTurns } from "./slim-turns";
import { parseTranscript } from "./transcript";
import type { SessionTranscript, SubagentMeta, SubagentSummary, TranscriptTurn } from "../types";

/** `…/<id>.jsonl` → `…/<id>/subagents`. */
function subagentsDir(transcriptPath: string): string {
  const base = transcriptPath.endsWith(".jsonl") ? transcriptPath.slice(0, -6) : transcriptPath;
  return `${base}/subagents`;
}

// No `/`, `.` or `_`, so a decoded path segment can't leave the subagents dir.
const AGENT_ID_RE = /^[a-z0-9-]+$/;

export function isValidAgentId(agentId: string): boolean {
  return AGENT_ID_RE.test(agentId);
}

/**
 * Read from disk, not from the transcript, where Workflow-spawned and nested agents have no chip. Pass
 * every transcript path: agents spawned before the session moved project dirs live beside the old file.
 */
export async function listSubagents(transcriptPaths: string[]): Promise<SubagentSummary[]> {
  const out: SubagentSummary[] = [];
  for (const path of transcriptPaths) out.push(...(await listSubagentsIn(subagentsDir(path))));
  out.sort((a, b) => (a.spawnDepth ?? 1) - (b.spawnDepth ?? 1) || a.description.localeCompare(b.description));
  return out;
}

// A meta file is written once, at spawn, and Home lists every live session's agents on each refresh.
const metaCache = new Map<string, SubagentMeta>();

async function listSubagentsIn(dir: string): Promise<SubagentSummary[]> {
  const out: SubagentSummary[] = [];
  try {
    for await (const name of new Glob("agent-*.meta.json").scan({ cwd: dir })) {
      const agentId = name.slice("agent-".length, -".meta.json".length);
      if (!agentId) continue;
      let meta = metaCache.get(`${dir}/${name}`);
      if (!meta) {
        try {
          const parsed = parseSubagentMeta(await Bun.file(`${dir}/${name}`).text());
          if (!parsed) continue; // half-written
          meta = parsed;
        } catch (err) {
          traceCatch(err);
          continue;
        }
        metaCache.set(`${dir}/${name}`, meta);
      }
      const jsonlPath = `${dir}/agent-${agentId}.jsonl`;
      const status = await subagentStatus(jsonlPath);
      const summary: SubagentSummary = {
        agentId,
        agentType: typeof meta.agentType === "string" ? meta.agentType : "agent",
        description: typeof meta.description === "string" ? meta.description : "",
        status,
      };
      if (typeof meta.spawnDepth === "number") summary.spawnDepth = meta.spawnDepth;
      if (status === "running") {
        const spawned = Bun.file(`${dir}/${name}`).lastModified;
        if (spawned) summary.startedAt = new Date(spawned).toISOString();
      }
      if (status !== "running") {
        // A done agent's jsonl never changes again, so its mtime is when it finished.
        try {
          const stat = await Bun.file(jsonlPath).stat();
          if (stat) summary.finishedAt = new Date(stat.mtimeMs).toISOString();
        } catch (err) {
          traceCatch(err);
        }
      }
      out.push(summary);
    }
  } catch (err) {
    traceCatch(err);
    return [];
  }
  return out;
}

// The task brief is often huge; capping it keeps the drill-in payload small.
const OPENING_TURN_CAP = 2048;

// A fork's transcript opens on the parent's own `Agent` call, inherited with its context; dropping
// that makes the brief the opening turn.
export function capOpeningTurn(turns: TranscriptTurn[]): void {
  const lead = turns[0];
  if (
    lead?.role === "assistant" &&
    turns[1]?.role === "user" &&
    lead.content.length > 0 &&
    lead.content.every((b) => b.type === "tool_use" && b.name === "Agent")
  ) {
    turns.shift();
  }
  const first = turns[0];
  if (!first || first.role !== "user") return;
  first.content = first.content.map((b) =>
    b.type === "text" && b.text.length > OPENING_TURN_CAP ? { type: "text", text: `${b.text.slice(0, OPENING_TURN_CAP)}… (truncated)` } : b,
  );
}

/**
 * Null on a bad agentId or when no file is found. An agent's file lives under whichever project dir
 * was live when it spawned, so every transcript's dir is tried, newest first.
 */
export async function getSubagentTranscript(sessionId: string, agentId: string): Promise<SessionTranscript | null> {
  if (!isValidAgentId(agentId)) return null;
  const paths = await resolveTranscriptPaths(sessionId);
  for (let i = paths.length - 1; i >= 0; i--) {
    const agentPath = `${subagentsDir(paths[i]!)}/agent-${agentId}.jsonl`;
    const lines: string[] = [];
    try {
      for await (const line of jsonlLines(agentPath)) lines.push(line);
    } catch (err) {
      traceCatch(err);
      continue;
    }
    const turns = slimTurns(parseTranscript(lines));
    capOpeningTurn(turns);
    return { turns };
  }
  return null;
}
