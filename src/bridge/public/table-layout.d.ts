/** Types for `table-layout.js` — plain ESM so the browser loads it unbuilt. */
import type { MarkedExtension, Token, Tokens } from "marked";

export type Run = { text: string; code?: boolean };
/** th/td: grid header/body cells; rk/rv: record label/value. */
export type Face = "th" | "td" | "rk" | "rv";
/** px width of `text` on one line. */
export type Measure = (face: Face, text: string, code: boolean) => number;
/** Horizontal padding and borders, and the records label-to-value gap, px — read from the CSS. */
export type Box = { cellPad: number; codePad: number; recPad: number; labelGap: number };
export type Form = { kind: "grid"; widths: number[] } | { kind: "records"; joinFirst: boolean; labelWidth: number; above: number[] };

export declare function runsOf(tokens: Token[] | undefined, out?: Run[]): Run[];
export declare function layoutTable(table: { head: Run[][]; rows: Run[][][] }, avail: number, measure: Measure, box: Box): Form;
export declare function tableHtml(token: Tokens.Table, inline: (tokens: Token[]) => string, avail: number, metrics?: { measure: Measure; box: Box }): string | null;
export declare function browserMetrics(): { measure: Measure; box: Box };
export declare function sizedTables(width: () => number, metrics?: () => { measure: Measure; box: Box }): MarkedExtension;
