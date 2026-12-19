// bun check, bun lint and bun fmt are built in from Bun 1.5. On an older Bun each one runs
// this repo's package.json script of the same name instead, which calls it again, without end.
if (!Bun.semver.satisfies(Bun.version, ">=1.5.0")) {
  console.error(`claude0's typecheck, lint and fmt need Bun 1.5.0 or newer, and this is Bun ${Bun.version}: run \`bun upgrade\`.`);
  process.exit(1);
}
