/** Screens as Claude draws them, for the tests that read a pane. */
import { fixture } from "./fixture";

export const RULE = "─".repeat(40);

export const screen = (...rows: string[]) => rows.join("\n");

/** The input box, 36 columns of text wide. */
export const box = (...rows: string[]) => screen(RULE, ...rows, RULE);

export const viewport = (name: string) => fixture(`viewport/${name}.plain.txt`);
