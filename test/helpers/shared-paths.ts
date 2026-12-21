/**
 * Portkey's modules import shared code by the path the bridge serves it at
 * (`/net-trace.js` is `src/shared/net-trace.js`, as tsconfig.web.json's `paths` maps it
 * for the typecheck). Resolve those imports the same way under bun test.
 */
import { plugin } from "bun";
import { existsSync } from "node:fs";

const SHARED = `${import.meta.dir}/../../src/shared`;

plugin({
  name: "portkey-shared-paths",
  setup(build) {
    build.onResolve({ filter: /^\/[\w.-]+\.js$/ }, (args) => {
      const path = `${SHARED}${args.path}`;
      return existsSync(path) ? { path } : undefined;
    });
  },
});
