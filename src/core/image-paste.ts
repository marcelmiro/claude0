/**
 * Image paste from a Mac client into a Claude pane on the remote host (ADR 27): a macOS Service
 * runs `claude0 paste-image`, which ships the pasteboard PNG over ssh to `claude0 receive-image`;
 * the host stores it as an upload and bracketed-pastes its path into the focused Claude pane.
 */

import { readFileSync } from "node:fs";
import { DEFAULT_CONFIG, pbsKeyEquivalent } from "./config";
import type { Config } from "../types";
import { traceCatch } from "./debug";

export const SERVICE_NAME = "claude0 paste-image";
/** Checked on the Mac, before any ssh. */
export const IMAGE_MAX_BYTES = 20 * 1024 * 1024;
/**
 * A dir, because mkdir is atomic. It holds the owner's pid, so a lock whose owner is gone is
 * reclaimed and a slow transfer is never mistaken for a stale one.
 */
export function pasteImageLockDir(home: string): string {
  return `${home}/.config/claude0/paste-image.lock`;
}

export function lockOwnerAlive(lockDir: string): boolean {
  try {
    const pid = Number(readFileSync(`${lockDir}/pid`, "utf8"));
    if (!Number.isInteger(pid) || pid <= 0) return false;
    process.kill(pid, 0);
    return true;
  } catch (err) {
    traceCatch(err);
    return false;
  }
}
/** A non-interactive ssh shell may lack the bun/claude0 dirs. */
const REMOTE_PATH = 'PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH"';
export function remoteClaude0(args: string): string {
  return `${REMOTE_PATH} claude0 ${args}`;
}
export const RECEIVE_COMMAND = remoteClaude0("receive-image");
export const RECEIVE_PROBE_COMMAND = remoteClaude0("--help");
export const SSH_OPTIONS = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5"];

export function imagePasteKey(config: Config | null): string {
  return config?.terminal.imagePasteKey ?? DEFAULT_CONFIG.terminal.imagePasteKey;
}

export function terminalBundleId(config: Config | null): string {
  return config?.notifications.terminalBundleId ?? DEFAULT_CONFIG.notifications.terminalBundleId;
}

export function describeKey(spec: string): string {
  return spec
    .split("+")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("+");
}

/** An Automator Service's key in NSServicesStatus, as `defaults read pbs` prints it. */
function pbsServiceKey(name: string): string {
  return `(null) - ${name} - runWorkflowAsService`;
}

/** `defaults read` prints keys containing `_` quoted. */
export function pbsHotkeyRegistered(servicesStatus: string, keyEquivalent: string): boolean {
  const at = servicesStatus.indexOf(pbsServiceKey(SERVICE_NAME));
  if (at === -1) return false;
  const entry = servicesStatus.slice(at, servicesStatus.indexOf("}", at) + 1);
  return entry.includes(`"key_equivalent" = "${keyEquivalent}";`);
}

/** As a `defaults write` argument, parsed as a plist literal: the quotes are part of the argv. */
export function pbsServiceKeyLiteral(name: string): string {
  return `"${pbsServiceKey(name)}"`;
}

/** The old-style plist value `pbs` stores per Service. */
export function pbsServiceValue(keyEquivalent: string): string {
  return `{enabled_context_menu=1; enabled_services_menu=1; key_equivalent="${keyEquivalent}";}`;
}

function serviceBundleDir(home: string): string {
  return `${home}/Library/Services/${SERVICE_NAME}.workflow`;
}

/** Services get a non-login /bin/zsh, so the PATH that reaches bun (the claude0 shebang) is set inline. */
export function pasteImageCommand(): string {
  return 'PATH="/opt/homebrew/bin:$HOME/.bun/bin:$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin" exec "$HOME/.local/bin/claude0" paste-image';
}

function xmlEscape(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

interface ServiceTemplates {
  infoPlist: string;
  wflow: string;
}

export function renderServiceBundle(templates: ServiceTemplates, bundleId: string): ServiceTemplates {
  return {
    infoPlist: templates.infoPlist.replace("{{SERVICE_NAME}}", xmlEscape(SERVICE_NAME)).replace("{{APP_BUNDLE_ID}}", xmlEscape(bundleId)),
    wflow: templates.wflow.replace("{{COMMAND_XML_ESCAPED}}", xmlEscape(pasteImageCommand())),
  };
}

export async function readServiceTemplates(templateDir: string): Promise<ServiceTemplates> {
  return {
    infoPlist: await Bun.file(`${templateDir}/service/Info.plist`).text(),
    wflow: await Bun.file(`${templateDir}/service/document.wflow`).text(),
  };
}

export function imagePasteManifest(home: string, config: Config | null, templates: ServiceTemplates) {
  const bundleId = terminalBundleId(config);
  const key = imagePasteKey(config);
  const dir = serviceBundleDir(home);
  const rendered = renderServiceBundle(templates, bundleId);
  return {
    key,
    keyEquivalent: pbsKeyEquivalent(key),
    dir,
    files: [
      { path: `${dir}/Contents/Info.plist`, content: rendered.infoPlist },
      { path: `${dir}/Contents/document.wflow`, content: rendered.wflow },
    ],
  };
}

interface PasteFacts {
  remoteHost: string | null;
  /** Null when the pasteboard holds no image. */
  imageBytes: number | null;
}

type PasteDecision = { action: "notify"; message: string } | { action: "push"; host: string };

export function decidePaste(facts: PasteFacts): PasteDecision {
  if (!facts.remoteHost) return { action: "notify", message: "Set terminal.remoteHost, then run claude0 setup" };
  if (facts.imageBytes === null) return { action: "notify", message: "No image on the clipboard" };
  if (facts.imageBytes > IMAGE_MAX_BYTES) {
    return {
      action: "notify",
      message: `Image is ${(facts.imageBytes / 1024 / 1024).toFixed(1)} MB — the limit is ${IMAGE_MAX_BYTES / 1024 / 1024} MB`,
    };
  }
  return { action: "push", host: facts.remoteHost };
}

export interface FocusedPane {
  id: string;
  /** Judged by the process on the pane's tty: `pane_current_command` reads the launching shell for some panes. */
  claude: boolean;
  shellMode: boolean;
}

interface ReceiveFacts {
  png: boolean;
  /** Null when no client is attached. */
  pane: FocusedPane | null;
}

export function receiveTarget(facts: ReceiveFacts): { ok: true; pane: FocusedPane } | { ok: false; reason: string } {
  if (!facts.png) return { ok: false, reason: "not a PNG" };
  if (!facts.pane) return { ok: false, reason: "no terminal attached" };
  // A `!` shell prompt would execute the pasted path as bash; a non-claude pane would type it.
  if (!facts.pane.claude || facts.pane.shellMode) {
    const why = facts.pane.shellMode ? "is in ! shell mode" : "runs no Claude";
    return { ok: false, reason: `focus a Claude prompt first (${facts.pane.id} ${why})` };
  }
  return { ok: true, pane: facts.pane };
}
