/**
 * `bun run test`. On Linux the tests get a network of their own, holding only loopback: Chrome drops every
 * connection, 127.0.0.1 included, when an interface comes or goes, as each container another session starts
 * makes one do. Elsewhere, or where user namespaces are off, they run on the host's.
 */
const ownNetwork = [
  ...["unshare", "--map-current-user", "--keep-caps", "--net"],
  // The capabilities go again, or a test of an unreadable file could read it.
  ...["sh", "-c", 'ip link set lo up && exec setpriv --ambient-caps=-all --inh-caps=-all "$@"', "sh"],
];

function works(): boolean {
  if (process.platform !== "linux" || !Bun.which("unshare")) return false;
  return Bun.spawnSync([...ownNetwork, "true"]).success;
}

const { exitCode } = Bun.spawnSync([...(works() ? ownNetwork : []), "bun", "test", "--parallel=4", ...process.argv.slice(2)], {
  stdio: ["inherit", "inherit", "inherit"],
});
process.exit(exitCode ?? 1); // null when a signal killed it, and exit(null) is 0
