/** Types for `table-layout.js` — plain ESM so the browser loads it unbuilt. */
import type { Token, Tokens } from "marked";

type Run = { text: string; code?: boolean };
type Face = "th" | "td" | "rk" | "rv";
type Measure = (face: Face, text: string, code: boolean) => number;
type Box = { cellPad: number; codePad: number; recPad: number };
type Form = { kind: "grid"; widths: number[] } | { kind: "records"; joinFirst: boolean; labelWidth: number; above: number[] };

export declare function runsOf(tokens: Token[] | undefined, out?: Run[]): Run[];
export declare function layoutTable(table: { head: Run[][]; rows: Run[][][] }, avail: number, measure: Measure, box: Box): Form;
export declare function tableHtml(token: Tokens.Table, inline: (tokens: Token[]) => string, avail: number, metrics?: { measure: Measure; box: Box }): string | null;
export declare function browserMetrics(): { measure: Measure; box: Box };
