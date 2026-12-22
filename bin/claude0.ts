#!/usr/bin/env -S bun --env-file=/dev/null
export {};

function help() {
  console.log(
    `
  \x1b[1mclaude0\x1b[0m — Claude0

  \x1b[1mUsage:\x1b[0m  claude0 [command]

  \x1b[1mCommands:\x1b[0m
    \x1b[36mnext\x1b[0m                Switch to next attention session (oldest first)
    \x1b[36mreset\x1b[0m               Reset all window names and clear attention state
    \x1b[36mstatus\x1b[0m              Tmux status-right monitor (⚡3 🔄2)
    \x1b[36mdev\x1b[0m                 Run this worktree's portkey on the Linux host (dev --help)
    \x1b[36mlist\x1b[0m                Print sessions with status, repo, and context %
    \x1b[36mswitch <name>\x1b[0m       Fuzzy-match a session by name and switch to it
    \x1b[36mimage FILE...\x1b[0m       Save screenshots for one private portkey report
    \x1b[36mnotify <message>\x1b[0m    Web-push a message to every subscribed device
    \x1b[36mhandoff <file> <dir> "<task>"\x1b[0m
                        Start a linked handoff when the user ran /handoff, else offer it for approval
    \x1b[36mspawn <dir> "<task>" --because "<words>"\x1b[0m
                        Start a linked session the user's message asked for (kickoff on stdin)
    \x1b[36msetup\x1b[0m               Install Claude0 for this machine's role (--role local|host|client;
                        host provisioning: --tz <zone> --swap-gb <n> --dry-run)
    \x1b[36mdoctor\x1b[0m              Check this machine's Claude0 install for its role (exit 0 = healthy)
    \x1b[36mconfig\x1b[0m              Print the absolute user config path
    \x1b[36mterminal [command]\x1b[0m  Manage local/remote terminal attachment
    \x1b[36msave-sessions\x1b[0m       Snapshot pane→session map for tmux-resurrect
    \x1b[36mrestore-sessions\x1b[0m    Restore Claude sessions after tmux-resurrect restore
    \x1b[36mresurrect <action>\x1b[0m  Run tmux-resurrect's save|restore script (resolves the install)

  \x1b[1mService commands\x1b[0m (run by launchd/systemd, not by hand):
    \x1b[36mbridge\x1b[0m              Serve the HTTP/SSE bridge for the mobile web app
    \x1b[36mdaemon\x1b[0m              Inbox daemon: snooze wakes, discovery, sidebar renderer
    \x1b[36mpaste-image\x1b[0m         Client Mac: ship the clipboard image to the host (the Service hotkey runs it)
    \x1b[36mreceive-image\x1b[0m       Host: paste a PNG from stdin into the focused Claude pane

  \x1b[1mOptions:\x1b[0m
    \x1b[36m-h, --help\x1b[0m          Show this help message

  Run \x1b[36mclaude0 terminal --help\x1b[0m for terminal commands.
`.trimEnd(),
  );
}

function terminalHelp() {
  console.log(
    `
  \x1b[1mclaude0 terminal\x1b[0m — Manage terminal attachment

  \x1b[1mUsage:\x1b[0m
    \x1b[36mclaude0 terminal\x1b[0m                   Attach using config.json's defaultTarget
    \x1b[36mclaude0 terminal local\x1b[0m             Attach to local tmux for this invocation
    \x1b[36mclaude0 terminal remote\x1b[0m            Attach to the configured remote host
    \x1b[36mclaude0 terminal status\x1b[0m            Show the effective terminal configuration

  \x1b[1mOptions:\x1b[0m
    \x1b[36m-h, --help\x1b[0m                     Show this help message
`.trimEnd(),
  );
}

const cmd = process.argv[2];

async function runTerminal(args: string[]): Promise<never> {
  const home = process.env.HOME;
  const installed = home ? `${home}/.config/claude0/terminal-launcher` : "";
  if (!installed || !(await Bun.file(installed).exists())) {
    // The bundled copy is a template (terminal.* values are baked in by setup),
    // so there is nothing runnable to fall back to.
    console.error("No terminal launcher installed. Run: claude0 setup");
    process.exit(2);
  }
  const child = Bun.spawn([installed, ...args], {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  process.exit(await child.exited);
}

switch (cmd) {
  case undefined:
    help();
    break;
  case "-h":
  case "--help":
    help();
    break;
  case "help":
    if (process.argv[3] === "terminal") terminalHelp();
    else help();
    break;
  case "next":
    await import("../src/cli").then((m) => m.next());
    break;
  case "reset":
    await import("../src/cli").then((m) => m.reset());
    break;
  case "status": {
    // A client machine has no local sessions — proxy the monitor to the host over
    // ssh so `claude0 status` reports the sessions the user actually cares about.
    // An unloadable config degrades to the local monitor, same as the monitor's
    // own fallback. Elsewhere (host/local), stay lean: this is tmux's 3s tick.
    const { loadConfig, resolveRole } = await import("../src/core/config");
    const config = await loadConfig().catch(async (err: unknown) => {
      (await import("../src/core/debug")).traceCatch(err);
      return null;
    });
    if (resolveRole(config) === "client") {
      const host = config?.terminal.remoteHost;
      if (!host) {
        console.error("claude0 status: set terminal.remoteHost, then run claude0 setup");
        process.exit(2);
      }
      const { remoteClaude0, SSH_OPTIONS } = await import("../src/core/image-paste");
      const child = Bun.spawn(["ssh", ...SSH_OPTIONS, host, remoteClaude0("status")], {
        stdin: "ignore",
        stdout: "inherit",
        stderr: "inherit",
      });
      process.exit(await child.exited);
    }
    const { focusedClient, recentTickOutput } = await import("../src/core/monitor-gate");
    const recent = recentTickOutput(focusedClient());
    if (recent !== null) {
      process.stdout.write(recent);
      break;
    }
    await import("../src/monitor");
    break;
  }
  case "image":
    try {
      await import("../src/core/report-images").then((m) => m.publishImages(process.argv.slice(3)));
    } catch (e) {
      (await import("../src/core/debug")).traceCatch(e);
      console.error("claude0 image:", e instanceof Error ? e.message : e);
      process.exitCode = 1;
    }
    break;
  case "dev":
    try {
      await import("../src/dev/cli").then((m) => m.dev(process.argv.slice(3)));
    } catch (err) {
      (await import("../src/core/debug")).traceCatch(err);
      console.error("c0 dev:", err instanceof Error ? err.message : err);
      process.exitCode = 1;
    }
    break;
  case "list":
    await import("../src/cli").then((m) => m.list());
    break;
  case "switch":
    await import("../src/cli").then((m) => m.switchTo(process.argv[3]));
    break;
  case "setup": {
    // "--role client" and "--role=client"; a missing value becomes "" so the
    // validator errors instead of silently falling back to inference. Same for
    // the host-provisioning flags --tz and --swap-gb.
    let role: string | undefined;
    let tz: string | undefined;
    let swapGb: string | undefined;
    let dryRun = false;
    for (let i = 3; i < process.argv.length; i++) {
      const arg = process.argv[i]!;
      if (arg === "--role") role = process.argv[++i] ?? "";
      else if (arg.startsWith("--role=")) role = arg.slice("--role=".length);
      else if (arg === "--tz") tz = process.argv[++i] ?? "";
      else if (arg.startsWith("--tz=")) tz = arg.slice("--tz=".length);
      else if (arg === "--swap-gb") swapGb = process.argv[++i] ?? "";
      else if (arg.startsWith("--swap-gb=")) swapGb = arg.slice("--swap-gb=".length);
      else if (arg === "--dry-run") dryRun = true;
      else {
        // a misspelled flag must not silently provision with defaults
        console.error(`claude0 setup: unknown argument "${arg}"`);
        process.exit(2);
      }
    }
    await import("../src/cli").then((m) => m.setup(role, { tz, swapGb, dryRun }));
    break;
  }
  case "doctor":
    await import("../src/cli").then((m) => m.doctor());
    break;
  case "config": {
    const { PATHS, ensureUserConfig } = await import("../src/core/config");
    await ensureUserConfig();
    console.log(PATHS.config);
    break;
  }
  case "terminal": {
    const args = process.argv.slice(3);
    if (args.some((arg) => arg === "-h" || arg === "--help" || arg === "help")) {
      terminalHelp();
      break;
    }
    await runTerminal(args);
    break;
  }
  case "save-sessions":
    await import("../src/cli").then((m) => m.saveSessions());
    break;
  case "restore-sessions":
    await import("../src/cli").then((m) => m.restoreSessions());
    break;
  case "resurrect":
    await import("../src/cli").then((m) => m.resurrect(process.argv[3]));
    break;
  case "question-hook":
    // Internal — invoked by pretooluse.sh to hold+answer an intercepted AskUserQuestion.
    await import("../src/cli").then((m) => m.questionHook());
    break;
  case "handoff":
    await import("../src/core/handoff").then((m) => m.offerHandoff(process.argv.slice(3)));
    break;
  case "spawn":
    await import("../src/core/handoff").then((m) => m.spawnSession(process.argv.slice(3)));
    break;
  case "handoff-hook":
    await import("../src/core/handoff").then((m) => m.handoffHook());
    break;
  case "peer-hook":
    // Internal — the SendMessage PreToolUse hook: wakes a session a peer message addresses after it exited.
    await import("../src/core/peer-wake").then((m) => m.peerHook());
    break;
  case "daemon":
    await import("../src/cli").then((m) => m.daemon());
    break;
  case "search-worker":
    // Internal — the sidebar renderer's search process (stdio JSON lines).
    await import("../src/sidebar/search-worker").then((m) => m.searchWorker());
    break;
  case "dictation-vocab":
    // Internal — the bridge's daily re-mine of the personal dictation vocabulary.
    await import("../src/core/dictation-vocab").then((m) => m.runDictationVocab());
    break;
  case "preview":
    // Internal — the sidebar's transcript preview, run inside a tmux popup.
    await import("../src/preview/viewer").then((m) => m.runPreview(process.argv[3]));
    break;
  case "sidebar-ctl":
    // Internal — M-s/M-S bindings send focus/toggle to the renderer.
    await import("../src/cli").then((m) => m.sidebarCtl(process.argv[3], process.argv[4]));
    break;
  case "bridge":
    try {
      (await import("../src/core/debug")).surviveUnhandledRejections("bridge");
      await import("../src/bridge/server").then((m) => m.startBridge());
    } catch (err) {
      (await import("../src/core/debug")).traceCatch(err);
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
    break;
  case "notify":
    await import("../src/cli").then((m) => m.notify(process.argv.slice(3).join(" ")));
    break;
  case "paste-image":
    await import("../src/paste-image").then((m) => m.pasteImage());
    break;
  case "receive-image":
    await import("../src/cli").then((m) => m.receiveImage());
    break;
  default:
    console.error(`Unknown command: ${cmd}`);
    help();
    process.exit(1);
}
