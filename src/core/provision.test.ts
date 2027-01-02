import "../../test/helpers/home";
import { TEST_HOME } from "../../test/helpers/home";
import { test, expect } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { planProvision, executeProvision, renderDryRun } from "./provision";
import { PRODUCT_UNITS } from "./doctor";
import type { Command, ProvisionContext, SystemState } from "./provision";

const ctx: ProvisionContext = {
  home: TEST_HOME,
  unitsDir: `${import.meta.dir}/../../config/units`,
  user: "marcel",
  tz: "Europe/London",
  swapGb: 16,
  bridgePort: "8473",
};

function satisfied(overrides: Partial<SystemState> = {}): SystemState {
  return {
    systemd: true,
    missingPackages: [],
    zshPath: "/usr/bin/zsh",
    loginShell: "/usr/bin/zsh",
    sysctlFilePresent: true,
    swapActive: true,
    fstabHasSwap: true,
    timezone: "Europe/London",
    journaldCapPresent: true,
    needrestartDirPresent: true,
    needrestartConfPresent: true,
    apparmorDirPresent: true,
    apparmorProfilePresent: true,
    apparmorParserPresent: true,
    lingerEnabled: true,
    staleUnits: [],
    bridgeEnvHasPort: false,
    bunPresent: true,
    claudePresent: true,
    tailscalePresent: true,
    tailscaleUp: true,
    tailscaleServing: true,
    claudeAuthed: true,
    ghAuthed: true,
    ...overrides,
  };
}

const step = (id: string, overrides: Partial<SystemState> = {}, over: Partial<ProvisionContext> = {}) =>
  planProvision(satisfied(overrides), { ...ctx, ...over }).find((s) => s.id === id);

test("a satisfied host only has its units enabled again, and sudo steps come before the user's", () => {
  const steps = planProvision(satisfied(), ctx);
  expect(steps.filter((s) => s.verdict !== "done").map((s) => s.id)).toEqual(["units-enable"]);
  const scopes = steps.map((s) => s.scope);
  expect(scopes).toEqual(scopes.toSorted());
});

test("every step reports itself, whatever the host already has", () => {
  const ids = (state: SystemState) => planProvision(state, ctx).map((s) => s.id);
  const bare = Object.fromEntries(Object.entries(satisfied()).map(([key, value]) => [key, value === true ? false : value]));
  expect(ids(satisfied())).toEqual(ids(satisfied(bare)));
  expect(ids(satisfied())).toEqual(ids(satisfied({ ...bare, systemd: true, tailscalePresent: true, tailscaleUp: true })));
});

test("each step comes after the one it needs", () => {
  const ids = planProvision(satisfied(), ctx).map((s) => s.id);
  for (const [first, then] of [
    ["packages", "login-shell"], // chsh refuses a shell that isn't installed
    ["tailscale-install", "tailscale-serve"],
    ["units", "units-enable"],
  ] as const) {
    expect(ids).toContain(first);
    expect(ids.indexOf(then), `${first}, then ${then}`).toBeGreaterThan(ids.indexOf(first));
  }
});

test("a host is missing what dpkg doesn't list as installed, the sidebar's netcat included", async () => {
  const bin = `${TEST_HOME}/dpkg-bin`;
  mkdirSync(bin, { recursive: true });
  const stanzas = "Package: tmux\nStatus: install ok installed\n\nPackage: mosh\nStatus: deinstall ok config-files\n";
  writeFileSync(`${bin}/dpkg`, `#!/bin/sh\nprintf '${stanzas.replaceAll("\n", "\\n")}'\nexit 1\n`);
  chmodSync(`${bin}/dpkg`, 0o755);
  const code = `import { probeSystemState } from "${import.meta.dir}/provision";
    console.log((await probeSystemState(${JSON.stringify(ctx)})).missingPackages.join(" "));`;
  // A process of its own, since Bun looks programs up in the PATH it started with.
  const proc = Bun.spawn([process.execPath, "-e", code], { env: { ...process.env, PATH: bin }, stdout: "pipe" });
  const missing = (await new Response(proc.stdout).text()).trim().split(" ");
  expect(missing).toContain("mosh");
  expect(missing).toContain("netcat-openbsd");
  expect(missing).not.toContain("tmux");
});

test("the inotify limits are high enough for many Claude sessions", () => {
  // Running out crashes a session with ENOSPC.
  expect(step("sysctl", { sysctlFilePresent: false })?.commands[0]?.stdin).toContain(
    "fs.inotify.max_user_watches = 1048576\nfs.inotify.max_user_instances = 16384\n",
  );
});

const units = `${TEST_HOME}/.config/systemd/user`;
test.each<[string, string, Partial<SystemState>, Partial<ProvisionContext>, string[]]>([
  [
    "packages that are missing, in one apt pass",
    "packages",
    { missingPackages: ["netcat-openbsd", "earlyoom"] },
    {},
    ["sudo apt-get update -qq", "sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq netcat-openbsd earlyoom"],
  ],
  [
    "another login shell, with zsh about to be installed",
    "login-shell",
    { loginShell: "/bin/bash", zshPath: null },
    {},
    ["sudo chsh -s /usr/bin/zsh marcel"],
  ],
  [
    "no inotify limits",
    "sysctl",
    { sysctlFilePresent: false },
    {},
    ["sudo tee /etc/sysctl.d/99-claude0-inotify.conf", "sudo sysctl --system"],
  ],
  [
    "no swap, of a chosen size",
    "swap",
    { swapActive: false, fstabHasSwap: false },
    { swapGb: 8 },
    [
      "sudo fallocate -l 8G /swapfile",
      "sudo chmod 600 /swapfile",
      "sudo mkswap /swapfile",
      "sudo swapon /swapfile",
      "sudo tee -a /etc/fstab",
    ],
  ],
  [
    "no swap, but fstab already lists it",
    "swap",
    { swapActive: false },
    {},
    ["sudo fallocate -l 16G /swapfile", "sudo chmod 600 /swapfile", "sudo mkswap /swapfile", "sudo swapon /swapfile"],
  ],
  ["another timezone", "timezone", { timezone: "Etc/UTC" }, {}, ["sudo timedatectl set-timezone Europe/London"]],
  ["no needrestart config", "needrestart", { needrestartConfPresent: false }, {}, ["sudo tee /etc/needrestart/conf.d/50-claude0.conf"]],
  [
    "no apparmor profile, and no parser to load it",
    "apparmor",
    { apparmorProfilePresent: false, apparmorParserPresent: false },
    {},
    ["sudo tee /etc/apparmor.d/bwrap"],
  ],
  ["no linger", "linger", { lingerEnabled: false }, {}, ["sudo loginctl enable-linger marcel"]],
  // Without pipefail a failed curl feeds the shell empty stdin and the step passes.
  [
    "no tailscale",
    "tailscale-install",
    { tailscalePresent: false },
    {},
    ["bash -c set -o pipefail; curl -fsSL https://tailscale.com/install.sh | sh"],
  ],
  [
    "a bridge tailscale doesn't serve",
    "tailscale-serve",
    { tailscaleServing: false },
    { bridgePort: "9000" },
    ["sudo tailscale serve --bg --https=9000 9000"],
  ],
  ["no bun", "bun", { bunPresent: false }, {}, ["bash -c set -o pipefail; curl -fsSL https://bun.sh/install | bash"]],
  ["no claude", "claude", { claudePresent: false }, {}, ["bash -c set -o pipefail; curl -fsSL https://claude.ai/install.sh | bash"]],
  [
    "units that differ from the repo's",
    "units",
    { staleUnits: ["tmux.service", "claude0-daemon.service"] },
    {},
    [
      `mkdir -p ${units}`,
      `cp ${ctx.unitsDir}/tmux.service ${units}/tmux.service`,
      `cp ${ctx.unitsDir}/claude0-daemon.service ${units}/claude0-daemon.service`,
    ],
  ],
])("a host with %s", (_, id, state, over, commands) => {
  const found = step(id, state, over);
  expect(found?.verdict).toBe("run");
  expect(found?.commands.map((c) => c.argv.join(" "))).toEqual(commands);
  // Without its stdin, tee writes an empty file.
  expect(found?.commands.filter((c) => c.argv.includes("tee") && !c.stdin)).toEqual([]);
});

test.each<[string, string, Partial<SystemState>, "done" | "blocked"]>([
  ["needrestart isn't installed", "needrestart", { needrestartDirPresent: false, needrestartConfPresent: false }, "done"],
  ["apparmor isn't installed", "apparmor", { apparmorDirPresent: false, apparmorProfilePresent: false }, "done"],
  ["timedatectl is missing", "timezone", { timezone: null }, "blocked"],
  ["tailscale isn't up", "tailscale-serve", { tailscaleUp: false, tailscaleServing: false }, "blocked"],
  ["there is no systemd", "swap", { systemd: false, swapActive: false }, "blocked"],
  ["there is no systemd", "linger", { systemd: false, lingerEnabled: false }, "blocked"],
  ["there is no systemd", "units", { systemd: false, staleUnits: ["tmux.service"] }, "blocked"],
  ["there is no systemd", "units-enable", { systemd: false }, "blocked"],
  ["there is no systemd", "bridge-port", { systemd: false }, "blocked"],
])("when %s, %s has nothing to run", (_, id, state, verdict) => {
  expect(step(id, state)).toMatchObject({ verdict, commands: [] });
});

/** Commands in `failing` exit 1. */
async function provision(state: SystemState, over: Partial<ProvisionContext> = {}, failing: string[] = []) {
  const ran: string[] = [];
  const lines: string[] = [];
  const context = { ...ctx, ...over };
  const exec = async ({ argv }: Command) => {
    ran.push(argv.join(" "));
    return failing.includes(argv.join(" ")) ? 1 : 0;
  };
  await executeProvision(planProvision(state, context), context, (line) => lines.push(line), exec);
  return { ran, lines };
}

test("only the steps that need it run, and each says what it did", async () => {
  const { ran, lines } = await provision(satisfied({ timezone: "Etc/UTC", tailscaleUp: false, tailscaleServing: false }));
  expect(ran).toEqual([
    "sudo timedatectl set-timezone Europe/London",
    "systemctl --user daemon-reload",
    ...PRODUCT_UNITS.map((unit) => `systemctl --user enable ${unit}`),
  ]);
  const said = lines.join("\n");
  expect(said).toMatch(/\[setup\]\S* timezone Etc\/UTC → Europe\/London/);
  expect(said).toMatch(/\[setup\]\S* packages already present/);
  expect(said).toMatch(/\[skip\]\S* tailscale not up/);
});

test("a failed required command stops there and names its step; a broken unit doesn't keep the others from being enabled", async () => {
  await expect(provision(satisfied({ swapActive: false }), {}, ["sudo fallocate -l 16G /swapfile"])).rejects.toThrow(
    "provisioning failed at swap",
  );
  const broken = ["sudo sysctl --system", `systemctl --user enable ${PRODUCT_UNITS[0]}`];
  const { ran, lines } = await provision(satisfied({ sysctlFilePresent: false }), {}, broken);
  expect(ran.filter((c) => c.startsWith("systemctl --user enable"))).toHaveLength(PRODUCT_UNITS.length);
  expect(lines.join("\n")).toContain(`could not enable user unit ${PRODUCT_UNITS[0]}`);
});

test("a bridge port other than the default is recorded for its unit, once", async () => {
  const path = `${TEST_HOME}/.config/claude0/bridge.env`;
  rmSync(path, { force: true });
  for (let i = 0; i < 2; i++) await provision(satisfied(), { bridgePort: "9000" });
  expect(readFileSync(path, "utf8")).toBe("CLAUDE0_BRIDGE_PORT=9000\n");
  expect(step("bridge-port", { bridgeEnvHasPort: true }, { bridgePort: "9000" })?.verdict).toBe("done");
  rmSync(path, { force: true });
});

test("a dry run lists every step with its commands, then the sign-ins left to do", () => {
  const render = (state: SystemState) => renderDryRun(planProvision(state, ctx), state, ctx).join("\n");
  const todo = render(satisfied({ missingPackages: ["earlyoom"], claudeAuthed: false, ghAuthed: false, tailscaleUp: false }));
  expect(todo).toMatch(/\[run \] packages .*\n +\$ sudo apt-get update -qq/);
  expect(todo).toMatch(/\[skip\] timezone .*already/);
  expect(todo.match(/\[todo\] .*/g)).toEqual([
    expect.stringContaining(" claude "),
    expect.stringContaining("gh auth login"),
    expect.stringContaining("sudo tailscale up --ssh"),
    expect.stringContaining("claude0 setup --role host"),
  ]);
  const signedIn = render(satisfied());
  expect(signedIn).not.toContain("[todo]");
  expect(signedIn).toContain(":8473/ on your iPhone, iPad and Mac");
});

test("systemd never gives up on a bridge that keeps crashing", async () => {
  const unit = await Bun.file(`${import.meta.dir}/../../config/units/claude0-bridge.service`).text();
  expect(unit).toMatch(/^Restart=always$/m);
  expect(unit).toMatch(/^StartLimitIntervalSec=0$/m);
});
