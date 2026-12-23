// How long a portkey Shell command may run on the host before it is killed
// (core/shell-run.ts). Plain ESM so the page loads it unbuilt: the Shell screen's
// request outwaits it and its hint states it, from this one number.
export const SHELL_RUN_LIMIT_MS = 30_000;
