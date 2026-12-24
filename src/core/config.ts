import { homedir } from "os";
import { dirname, resolve } from "path";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { link, rename, rm, writeFile } from "node:fs/promises";
import type { Config, DeploymentRole, TmuxKeys } from "../types";
import { WORKTREES_DIR } from "./git";
import { isOneOf, isRecord as isObject } from "./parse";
import { traceCatch } from "./debug";
import { errorText } from "../shared/error-text.js";

// CLAUDE0_HOME overrides the home root, for claude0's files and for Claude Code's (tests point it at a temp dir; bun's
// os.homedir() ignores a runtime-set $HOME, so an env seam is the reliable hook).
const HOME = process.env.CLAUDE0_HOME ?? homedir();
const CONFIG_DIR = `${HOME}/.config/claude0`;
const CLAUDE_DIR: string = `${HOME}/.claude`;
const TRANSCRIPTS: string = `${CLAUDE_DIR}/projects`;

/** What the hook scripts (bash, src/cli.ts) read and write as well, by name under `PATHS.dir`. */
export const HOOK_FILES = {
  panes: "panes", // <pane id> → session id
  events: "events", // <session id>.jsonl
  pending: "pending", // <session id>.json: an approval or question held for the phone
  decisions: "decisions", // <session id>.json: the phone's answer to it
  bridgeConsumer: "bridge-consumer", // touched while a phone is connected
  sessionContext: "session-context.md",
} as const;

export const PATHS = {
  dir: CONFIG_DIR,
  config: `${CONFIG_DIR}/config.json`,
  configSchema: `${CONFIG_DIR}/config.schema.json`,
  state: `${CONFIG_DIR}/state.json`,
  uploads: `${CONFIG_DIR}/uploads`, // images uploaded from the mobile bridge, pasted into a pane
  panes: `${CONFIG_DIR}/${HOOK_FILES.panes}`,
  events: `${CONFIG_DIR}/${HOOK_FILES.events}`,
  pending: `${CONFIG_DIR}/${HOOK_FILES.pending}`,
  decisions: `${CONFIG_DIR}/${HOOK_FILES.decisions}`,
  bridgeConsumer: `${CONFIG_DIR}/${HOOK_FILES.bridgeConsumer}`,
  sidebarSock: `${CONFIG_DIR}/sidebar.sock`,
  sidebarAutostart: `${CONFIG_DIR}/inbox-sidebar-autostart-default`, // exists: every window gets a sidebar, unless M-S hid them
  claude: CLAUDE_DIR, // Claude Code's own files
  transcripts: TRANSCRIPTS, // <project>/<session id>.jsonl
} as const;

/**
 * Complete defaults — the single source for fresh-config generation, per-key
 * fallbacks at points of use, and the missing-key merge in `ensureUserConfig`.
 * Lives in code (not a shipped JSON file) so a code fallback and the written
 * template can never drift apart.
 */
export const DEFAULT_CONFIG = {
  $schema: "./config.schema.json",
  schemaVersion: 1,
  repositories: {
    roots: ["~/dev"],
  },
  terminal: {
    defaultTarget: "local",
    remoteHost: null,
    localSession: "main",
    remoteSession: "main",
    imagePasteKey: "cmd+shift+v",
  },
  ui: {
    statusMonitor: true,
    windowPrefix: true,
    repoAbbreviations: {},
    composerSkills: ["/compact"],
  },
  notifications: {
    native: true,
    terminalBundleId: "com.mitchellh.ghostty",
    // "" ⇒ derive from `git config user.email` at point of use
    pushContact: "",
  },
  tmux: {
    keys: {
      next: "prefix a",
      sidebarFocus: "M-s",
      sidebarToggle: "M-S",
    },
  },
} satisfies Config;
let atomicSeq = 0;
// Unique to this process and write: two writers sharing one temp file can rename each other's half-written text
// into place. Ends in `.tmp`, which directory scans skip as an in-flight write.
const tmpFor = (path: string) => `${path}.${process.pid}.${++atomicSeq}.tmp`;

/**
 * Write `text` to `path` atomically (tmp→rename) so a concurrent reader never
 * sees a half-written file, and a concurrent writer never shares its temp file.
 * Throws on failure, leaving no temp file — callers decide whether that's fatal.
 */
export function writeAtomic(path: string, text: string): void {
  const tmp = tmpFor(path);
  try {
    writeFileSync(tmp, text);
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** `writeAtomic` without blocking the event loop. */
export async function writeAtomicAsync(path: string, text: string): Promise<void> {
  const tmp = tmpFor(path);
  try {
    await writeFile(tmp, text);
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

/** `writeAtomicAsync`, only when `path` doesn't exist: false, and nothing written, when it does. */
export async function createAtomicAsync(path: string, text: string): Promise<boolean> {
  const tmp = tmpFor(path);
  try {
    await writeFile(tmp, text);
    await link(tmp, path);
    return true;
  } catch (err) {
    traceCatch(err);
    if (err instanceof Error && "code" in err && err.code === "EEXIST") return false;
    throw err;
  } finally {
    await rm(tmp, { force: true });
  }
}

/** A file's text, or null when it can't be read (missing, unreadable). */
export async function readText(path: string): Promise<string | null> {
  try {
    return await Bun.file(path).text();
  } catch (err) {
    traceCatch(err);
    return null;
  }
}

function cloneDefault(): Config {
  return structuredClone(DEFAULT_CONFIG);
}

function stringsAt(value: unknown, path: string, { nonEmpty = false } = {}): string[] {
  const strings = Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
  if (!Array.isArray(value) || strings.length !== value.length || (nonEmpty && strings.some((item) => item.length === 0))) {
    throw new Error(`${path} must be an array of${nonEmpty ? " non-empty" : ""} strings`);
  }
  return strings;
}

function stringAt(value: unknown, path: string): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${path} must be a non-empty string`);
  return value;
}

function booleanAt(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") throw new Error(`${path} must be a boolean`);
  return value;
}

const TMUX_KEY_NAMES = Object.keys(DEFAULT_CONFIG.tmux.keys).filter((k) => isOneOf(k, DEFAULT_CONFIG.tmux.keys));

/** Refuses a key `known` lacks: a section of `DEFAULT_CONFIG`, which holds every key a user may set but `deployment`. */
function onlyKeys(value: Record<string, unknown>, known: object, path: string): void {
  const unknown = Object.keys(value).filter((key) => !Object.hasOwn(known, key));
  if (unknown.length) throw new Error(`${path} contains unknown ${unknown.length === 1 ? "key" : "keys"}: ${unknown.join(", ")}`);
}

/** Validate the complete v1 file. Config mistakes are surfaced, never silently defaulted. */
export function validateConfig(value: unknown): Config {
  if (!isObject(value)) throw new Error("config must be a JSON object");
  onlyKeys(value, { ...DEFAULT_CONFIG, deployment: true }, "config");
  if (value.schemaVersion !== 1) throw new Error(`schemaVersion must be 1 (received ${String(value.schemaVersion)})`);
  if (value.$schema !== undefined && typeof value.$schema !== "string") throw new Error("$schema must be a string");

  // Optional on purpose, and deliberately NOT in DEFAULT_CONFIG: the missing-key
  // merge would stamp role "local" onto a machine whose real role is inferred
  // differently. Absent ⇒ resolveRole infers at point of use.
  let deployment: Config["deployment"];
  if (value.deployment !== undefined) {
    if (!isObject(value.deployment)) throw new Error("deployment must be an object");
    onlyKeys(value.deployment, { role: true }, "deployment");
    const role = value.deployment.role;
    if (role !== "local" && role !== "host" && role !== "client") {
      throw new Error('deployment.role must be "local", "host" or "client"');
    }
    deployment = { role };
  }

  if (!isObject(value.repositories)) throw new Error("repositories must be an object");
  onlyKeys(value.repositories, DEFAULT_CONFIG.repositories, "repositories");
  const roots = stringsAt(value.repositories.roots, "repositories.roots", { nonEmpty: true });
  if (roots.length === 0) throw new Error("repositories.roots must contain at least one directory");

  if (!isObject(value.terminal)) throw new Error("terminal must be an object");
  onlyKeys(value.terminal, DEFAULT_CONFIG.terminal, "terminal");
  if (value.terminal.defaultTarget !== "local" && value.terminal.defaultTarget !== "remote") {
    throw new Error('terminal.defaultTarget must be "local" or "remote"');
  }
  if (value.terminal.remoteHost !== null && typeof value.terminal.remoteHost !== "string") {
    throw new Error("terminal.remoteHost must be a string or null");
  }
  // Optional (back-filled by ensureUserConfig): absent ⇒ the default chord at point of use.
  let imagePasteKey: string | undefined;
  if (value.terminal.imagePasteKey !== undefined) {
    imagePasteKey = stringAt(value.terminal.imagePasteKey, "terminal.imagePasteKey");
    try {
      pbsKeyEquivalent(imagePasteKey);
    } catch (error) {
      throw new Error(`terminal.imagePasteKey: ${errorText(error)}`, { cause: error });
    }
  }

  if (!isObject(value.ui)) throw new Error("ui must be an object");
  onlyKeys(value.ui, DEFAULT_CONFIG.ui, "ui");
  const composerSkills = value.ui.composerSkills;
  const isSlashCommand = (s: unknown): s is string => typeof s === "string" && /^\/\S+$/.test(s);
  if (composerSkills !== undefined && !(Array.isArray(composerSkills) && composerSkills.every(isSlashCommand))) {
    throw new Error('ui.composerSkills must be an array of slash commands like "/compact"');
  }
  let repoAbbreviations: Record<string, string> | undefined;
  if (value.ui.repoAbbreviations !== undefined) {
    if (!isObject(value.ui.repoAbbreviations)) throw new Error("ui.repoAbbreviations must be an object");
    repoAbbreviations = {};
    for (const [repo, short] of Object.entries(value.ui.repoAbbreviations)) {
      if (typeof short !== "string" || short.length === 0) {
        throw new Error(`ui.repoAbbreviations.${repo} must be a non-empty string`);
      }
      repoAbbreviations[repo] = short;
    }
  }
  if (!isObject(value.notifications)) throw new Error("notifications must be an object");
  onlyKeys(value.notifications, DEFAULT_CONFIG.notifications, "notifications");
  // Optional on purpose ($schema precedent): absent falls back to the Ghostty default
  // at the point of use; "" is a real value meaning "no -activate on click".
  if (value.notifications.terminalBundleId !== undefined && typeof value.notifications.terminalBundleId !== "string") {
    throw new Error("notifications.terminalBundleId must be a string");
  }
  // Absent or "" ⇒ derive from `git config user.email` at point of use.
  if (value.notifications.pushContact !== undefined && typeof value.notifications.pushContact !== "string") {
    throw new Error("notifications.pushContact must be a string");
  }
  let tmux: Config["tmux"];
  if (value.tmux !== undefined) {
    if (!isObject(value.tmux)) throw new Error("tmux must be an object");
    onlyKeys(value.tmux, DEFAULT_CONFIG.tmux, "tmux");
    if (value.tmux.keys !== undefined) {
      if (!isObject(value.tmux.keys)) throw new Error("tmux.keys must be an object");
      onlyKeys(value.tmux.keys, DEFAULT_CONFIG.tmux.keys, "tmux.keys");
      const keys: Partial<TmuxKeys> = {};
      for (const name of TMUX_KEY_NAMES) {
        const spec = value.tmux.keys[name];
        if (spec === undefined) continue;
        if (typeof spec !== "string") throw new Error(`tmux.keys.${name} must be a string`);
        const problem = tmuxKeyProblem(spec);
        if (problem) throw new Error(`tmux.keys.${name}: ${problem}`);
        keys[name] = spec;
      }
      tmux = { keys };
    } else {
      tmux = {};
    }
  }
  if (tmux?.keys) {
    // Collisions are checked on the RESOLVED set: a user key can also collide with
    // another binding's default (e.g. next "M-s" vs sidebarFocus's default "M-s").
    // tmux keeps only the last bind for a table+key, so a collision would silently
    // disable one of the two actions.
    const resolved = tmuxKeys({ ...DEFAULT_CONFIG, tmux });
    const byBind = new Map<string, string>();
    for (const name of TMUX_KEY_NAMES) {
      const spec = resolved[name];
      const parsed = parseTmuxKey(spec);
      const bind = `${parsed.table} ${parsed.key}`;
      const other = byBind.get(bind);
      if (other) throw new Error(`tmux.keys: ${other} and ${name} both bind "${spec}"`);
      byBind.set(bind, name);
    }
  }

  return {
    ...(value.$schema === undefined ? {} : { $schema: value.$schema }),
    schemaVersion: 1,
    ...(deployment === undefined ? {} : { deployment }),
    repositories: { roots },
    terminal: {
      defaultTarget: value.terminal.defaultTarget,
      remoteHost: value.terminal.remoteHost,
      localSession: stringAt(value.terminal.localSession, "terminal.localSession"),
      remoteSession: stringAt(value.terminal.remoteSession, "terminal.remoteSession"),
      ...(imagePasteKey === undefined ? {} : { imagePasteKey }),
    },
    ui: {
      statusMonitor: booleanAt(value.ui.statusMonitor, "ui.statusMonitor"),
      windowPrefix: booleanAt(value.ui.windowPrefix, "ui.windowPrefix"),
      ...(repoAbbreviations === undefined ? {} : { repoAbbreviations }),
      ...(composerSkills === undefined ? {} : { composerSkills }),
    },
    notifications: {
      native: booleanAt(value.notifications.native, "notifications.native"),
      ...(value.notifications.terminalBundleId === undefined ? {} : { terminalBundleId: value.notifications.terminalBundleId }),
      ...(value.notifications.pushContact === undefined ? {} : { pushContact: value.notifications.pushContact }),
    },
    ...(tmux === undefined ? {} : { tmux }),
  };
}

const KEY_TOKEN = /^[A-Za-z0-9]+$/;
/** Modifiers stripped, is the remaining key name letters/digits only? */
function safeKeyToken(key: string): boolean {
  return KEY_TOKEN.test(key.replace(/^(?:[MCS]-)+/, ""));
}
/**
 * Validate a tmux key spec ("prefix a" ⇒ prefix table, bare "M-s" ⇒ root table).
 * Returns a problem description, or null when valid. A bare unmodified key in the
 * root table is rejected: `bind-key -n a` would swallow every literal `a` typed
 * into any pane. Key tokens are limited to letters/digits — which covers named keys
 * (Up, Space, BSpace, F5, …) — because quotes, `;` and `\` re-tokenize the rendered
 * `bind-key` line when tmux sources the fragment (a bare `;` key even turns the
 * bound command into one that runs immediately at source time).
 */
export function tmuxKeyProblem(spec: string): string | null {
  const parts = spec.trim().split(/\s+/);
  if (parts.length === 2 && parts[0] === "prefix") {
    if (!parts[1]) return 'missing key after "prefix"';
    return safeKeyToken(parts[1])
      ? null
      : `key "${parts[1]}" may only use modifiers plus letters/digits (named keys like Up/BSpace/F5 included)`;
  }
  if (parts.length !== 1 || !parts[0]) return 'must be "prefix <key>" or a modified root-table key like "M-s"';
  const key = parts[0];
  if (/^F\d{1,2}$/i.test(key)) return null;
  if (/^(?:[MCS]-)+/.test(key)) {
    return safeKeyToken(key) ? null : `key "${key}" may only use modifiers plus letters/digits (named keys like Up/BSpace/F5 included)`;
  }
  return `root-table binding "${key}" needs a modifier (e.g. "M-${key}") — an unmodified key would swallow that character in every pane; use "prefix ${key}" for a prefixed binding`;
}

const PBS_MODIFIERS: Record<string, string> = { cmd: "@", ctrl: "^", alt: "~", shift: "$" };
/**
 * Render a "cmd+shift+v"-style chord as the `key_equivalent` string macOS `pbs`
 * stores for a Service hotkey: modifier glyphs (`@` cmd, `^` ctrl, `~` alt, `$`
 * shift) in that fixed order, then the single lowercase key character. Throws on
 * an unknown or missing modifier, or a key that isn't exactly one letter/digit.
 */
export function pbsKeyEquivalent(spec: string): string {
  const parts = spec.trim().toLowerCase().split("+");
  const key = parts.pop() ?? "";
  if (!/^[a-z0-9]$/.test(key)) throw new Error(`key "${key}" must be a single letter or digit (e.g. "cmd+shift+v")`);
  const glyphs = new Set<string>();
  for (const modifier of parts) {
    const glyph = PBS_MODIFIERS[modifier];
    if (!glyph) throw new Error(`unknown modifier "${modifier}" (use cmd, ctrl, alt, shift)`);
    glyphs.add(glyph);
  }
  if (glyphs.size === 0) throw new Error(`"${spec}" needs at least one modifier (e.g. "cmd+shift+v")`);
  return ["@", "^", "~", "$"].filter((glyph) => glyphs.has(glyph)).join("") + key;
}

/** Parse a validated tmux key spec into its bind table + key. */
export function parseTmuxKey(spec: string): { table: "prefix" | "root"; key: string } {
  const problem = tmuxKeyProblem(spec);
  if (problem) throw new Error(`invalid tmux key "${spec}": ${problem}`);
  const parts = spec.trim().split(/\s+/);
  return parts.length === 2 ? { table: "prefix", key: parts[1]! } : { table: "root", key: parts[0]! };
}

/** Resolved tmux.keys with defaults filled per key. */
export function tmuxKeys(config: Config | null): TmuxKeys {
  const defaults = DEFAULT_CONFIG.tmux.keys;
  const user = config?.tmux?.keys ?? {};
  return {
    next: user.next ?? defaults.next,
    sidebarFocus: user.sidebarFocus ?? defaults.sidebarFocus,
    sidebarToggle: user.sidebarToggle ?? defaults.sidebarToggle,
  };
}

/**
 * This machine's deployment role: the configured value when present, otherwise
 * inferred — linux runs the host; a Mac pointed at a remote terminal is the
 * client at the desk; anything else is the single-machine local deployment.
 * The inference is a point-of-use default (the missing-key merge never adds it);
 * `deployment.role` freezes it, and setup writes an inferred host or client there
 * (`resolveSetupRole` in cli.ts).
 */
export function resolveRole(config: Config | null, platform: NodeJS.Platform = process.platform): DeploymentRole {
  const configured = config?.deployment?.role;
  if (configured !== undefined) return configured;
  if (platform === "linux") return "host";
  if (platform === "darwin" && config?.terminal.defaultTarget === "remote") return "client";
  return "local";
}

/** Parse JSON separately so syntax diagnostics can be tested without mutating user state. */
export function parseConfigJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`Invalid JSON: ${errorText(error)}`, { cause: error });
  }
}

// Last successfully loaded config. Sync hot paths that can't await (e.g.
// abbreviateRepo inside window-name building) read it via configCache();
// entry points populate it with their startup loadConfig().
let cachedConfig: Config | null = null;

/** The last loadConfig() result, falling back to defaults if none loaded yet. */
export function configCache(): Config {
  return cachedConfig ?? cloneDefault();
}

export async function loadConfig(): Promise<Config> {
  let text: string;
  try {
    text = await Bun.file(PATHS.config).text();
  } catch (err) {
    traceCatch(err);
    return (cachedConfig = cloneDefault());
  }

  let raw: unknown;
  try {
    raw = parseConfigJson(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message.replace(/^Invalid JSON:\s*/, "") : String(error);
    throw new Error(`Invalid JSON in ${PATHS.config}: ${detail}`, { cause: error });
  }

  try {
    return (cachedConfig = validateConfig(raw));
  } catch (error) {
    throw new Error(`Invalid Claude0 config at ${PATHS.config}: ${errorText(error)}`, {
      cause: error,
    });
  }
}

/**
 * Add keys the defaults have and the user's file lacks — never overwrite a present
 * value (an explicit "" included). Keeps the materialized file complete (every knob
 * visible) as new keys ship, while `validateConfig` keeps new keys optional so a
 * not-yet-merged file still loads between an upgrade and the next `claude0 setup`.
 * Runs after validation in `ensureUserConfig`, so the input is a valid v1 shape.
 */
function mergeMissingKeys(user: Record<string, unknown>, defaults: Record<string, unknown>): boolean {
  let changed = false;
  for (const [key, def] of Object.entries(defaults)) {
    const current = user[key];
    if (current === undefined) {
      user[key] = structuredClone(def);
      changed = true;
    } else if (isObject(current) && isObject(def)) {
      changed = mergeMissingKeys(current, def) || changed;
    }
  }
  return changed;
}

/** Inverse of the `~` expansion applied at points of use (see git.ts). */
function collapseHome(path: string): string {
  const home = homedir();
  return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

/** Install discoverable defaults/schema; back-fills keys shipped since the user's
 *  file was written, never replacing a present value. */
export async function ensureUserConfig(): Promise<boolean> {
  mkdirSync(PATHS.dir, { recursive: true });
  let created = false;
  if (!(await Bun.file(PATHS.config).exists())) {
    // Fresh config only: seed repositories.roots with the directory the claude0
    // checkout lives in, so a clone anywhere works without editing config. Code
    // running from a worktree (<repo>/.claude/worktrees/<name>) seeds from the
    // base repo, not the worktrees dir. The static "~/dev" default remains the
    // fallback and back-fill value.
    const fresh = structuredClone(DEFAULT_CONFIG);
    const checkoutPath = resolve(`${import.meta.dir}/../..`);
    const wtAt = checkoutPath.lastIndexOf(`/${WORKTREES_DIR}/`);
    const checkout = wtAt === -1 ? checkoutPath : checkoutPath.slice(0, wtAt);
    fresh.repositories.roots = [collapseHome(dirname(checkout))];
    writeAtomic(PATHS.config, `${JSON.stringify(fresh, null, 2)}\n`);
    created = true;
  }
  const schemaSource = `${import.meta.dir}/../../config/config.schema.json`;
  const schema = await Bun.file(schemaSource).text();
  if (!(await Bun.file(PATHS.configSchema).exists()) || (await Bun.file(PATHS.configSchema).text()) !== schema) {
    writeAtomic(PATHS.configSchema, schema);
  }
  // Validate after the schema is present so editor diagnostics work immediately.
  await loadConfig();
  // Back-fill AFTER validation: an invalid file has already thrown above, untouched.
  // Merged keys come from DEFAULT_CONFIG, so the result stays valid by construction.
  const raw = parseConfigJson(await Bun.file(PATHS.config).text());
  if (isObject(raw) && mergeMissingKeys(raw, DEFAULT_CONFIG)) {
    writeAtomic(PATHS.config, `${JSON.stringify(raw, null, 2)}\n`);
  }
  return created;
}

export async function saveConfig(config: Config): Promise<void> {
  mkdirSync(PATHS.dir, { recursive: true });
  const validated = validateConfig(config);
  writeAtomic(PATHS.config, `${JSON.stringify(validated, null, 2)}\n`);
}
