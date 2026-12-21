/**
 * The one parser per file format Claude Code writes and claude0 only reads (types in src/types.ts).
 * Each checks the text is an object carrying the fields its type requires. Every other field is
 * optional, and TypeScript lets an object of unknown values stand for optional fields without a
 * cast, so their value types are trusted, not checked: they are Claude Code's, as its real files
 * show them (src/types.ts). This module is that trust's one place. Null when the text isn't JSON
 * (a torn line) or isn't that shape.
 */
import type {
  ClaudeSettings,
  HookEvent,
  InstalledPlugins,
  NativeSessionFile,
  PluginManifest,
  SessionIndex,
  SessionIndexEntry,
  SubagentMeta,
  TranscriptRecord,
} from "../types";
import { has, hasOneOf, isRecord, parseJson } from "./parse";

/** One transcript line (`~/.claude/projects/<dir>/<id>.jsonl`, a subagent's or a workflow agent's). */
export function parseRecord(line: string): TranscriptRecord | null {
  const v = parseJson(line);
  return isRecord(v) && has(v, "type", "string") ? v : null;
}

const HOOK_EVENT_NAMES: Record<HookEvent["hook_event_name"], true> = {
  SessionStart: true,
  UserPromptSubmit: true,
  PreToolUse: true,
  PostToolUse: true,
  Notification: true,
  Stop: true,
  SubagentStop: true,
  PreCompact: true,
  PostCompact: true,
};

/** One hook payload: stdin of a hook command, or a line of claude0's `events/<session_id>.jsonl` log of them. */
export function parseHookEvent(text: string): HookEvent | null {
  const v = parseJson(text);
  return isRecord(v) && hasOneOf(v, "hook_event_name", HOOK_EVENT_NAMES) && has(v, "session_id", "string") ? v : null;
}

/** `~/.claude/sessions/<pid>.json`. */
export function parseNativeSessionFile(text: string): NativeSessionFile | null {
  const v = parseJson(text);
  return isRecord(v) ? v : null;
}

/** `subagents/agent-<id>.meta.json`. */
export function parseSubagentMeta(text: string): SubagentMeta | null {
  const v = parseJson(text);
  return isRecord(v) ? v : null;
}

/** Whether `claude auth status` output says the CLI is logged in. */
export function claudeLoggedIn(text: string): boolean {
  const v = parseJson(text);
  return isRecord(v) && v.loggedIn === true;
}

/** `settings.json`; the object keeps every key, so a rewrite of it preserves the ones claude0 doesn't type. */
export function parseClaudeSettings(text: string): ClaudeSettings | null {
  const v = parseJson(text);
  return isRecord(v) ? v : null;
}

function indexEntry(e: unknown): SessionIndexEntry | null {
  return isRecord(e) &&
    has(e, "sessionId", "string") &&
    has(e, "fullPath", "string") &&
    has(e, "fileMtime", "number") &&
    has(e, "firstPrompt", "string") &&
    has(e, "summary", "string") &&
    has(e, "messageCount", "number") &&
    has(e, "created", "string") &&
    has(e, "modified", "string") &&
    has(e, "gitBranch", "string") &&
    has(e, "projectPath", "string") &&
    has(e, "isSidechain", "boolean")
    ? e
    : null;
}

/** `~/.claude/plugins/installed_plugins.json`. */
export function parseInstalledPlugins(text: string): InstalledPlugins | null {
  const v = parseJson(text);
  return isRecord(v) ? v : null;
}

/** A plugin's `.claude-plugin/plugin.json`. */
export function parsePluginManifest(text: string): PluginManifest | null {
  const v = parseJson(text);
  return isRecord(v) ? v : null;
}

/** A project's `sessions-index.json`, which older Claude Code versions wrote, keeping the entries that carry every field. */
export function parseSessionIndex(text: string): SessionIndex | null {
  const v = parseJson(text);
  if (!isRecord(v) || !has(v, "version", "number") || !Array.isArray(v.entries)) return null;
  return { version: v.version, entries: v.entries.flatMap((e) => indexEntry(e) ?? []) };
}
