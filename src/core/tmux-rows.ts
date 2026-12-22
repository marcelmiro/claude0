/**
 * Field separator for tmux `-F` output. Not `\t` or any control character: tmux sanitizes
 * those to `_` for a client running outside tmux, which the daemon, the bridge and the
 * monitor always are. Only a row's last field may hold it: that field takes the rest of
 * the line, so put the free-text one (a name, a path, a command) last.
 */
export const FIELD_SEP = "<|>";

/** One `-F` row: each field by its name. */
export type TmuxRow<K extends string> = Record<K, string>;

/**
 * The `-F` format for `fields`: each is the tmux variable of its name (`pane_id` →
 * `#{pane_id}`), unless `exprs` gives it a format expression of its own.
 */
export function tmuxFormat<K extends string>(fields: readonly K[], exprs: Partial<Record<NoInfer<K>, string>> = {}): string {
  return fields.map((f) => exprs[f] ?? `#{${f}}`).join(FIELD_SEP);
}

function complete<K extends string>(row: Partial<TmuxRow<K>>, fields: readonly K[]): row is TmuxRow<K> {
  return fields.every((f) => row[f] !== undefined);
}

/** `-F` output in `tmuxFormat(fields)` → one row per line; a blank line or one short of a field is dropped. */
export function parseTmuxRows<K extends string>(fields: readonly K[], out: string): TmuxRow<K>[] {
  const rows: TmuxRow<K>[] = [];
  for (const line of out.split("\n")) {
    const parts = line.split(FIELD_SEP);
    if (!line || parts.length < fields.length) continue;
    const row: Partial<TmuxRow<K>> = {};
    fields.forEach((f, i) => {
      row[f] = i === fields.length - 1 ? parts.slice(i).join(FIELD_SEP) : parts[i];
    });
    if (complete(row, fields)) rows.push(row);
  }
  return rows;
}

/**
 * Run `tmux <args>` with `fields`' format appended — after `-p` for `display-message`,
 * after `-F` for the rest — and parse its rows. Throws when tmux fails.
 */
export async function tmuxRows<const K extends string>(
  args: readonly string[],
  fields: readonly K[],
  exprs: Partial<Record<NoInfer<K>, string>> = {},
): Promise<TmuxRow<K>[]> {
  const flag = args.includes("display-message") ? "-p" : "-F";
  return parseTmuxRows(fields, await Bun.$`tmux ${args} ${flag} ${tmuxFormat(fields, exprs)}`.quiet().text());
}

/**
 * The row with the newest `client_activity`: the client the user last typed in. With a
 * second client attached (a stray phone ssh), list order would pick by attach time instead.
 */
export function mostActive<R extends { client_activity: string }>(rows: readonly R[]): R | undefined {
  const epoch = (r: R) => Number(r.client_activity) || 0; // an unparseable epoch never outranks a real one
  let top: R | undefined;
  for (const r of rows) if (!top || epoch(r) > epoch(top)) top = r;
  return top;
}

/** The name of the client the user last typed in, or undefined with none attached. Throws when tmux fails. */
export async function mostActiveClient(): Promise<string | undefined> {
  return mostActive(await tmuxRows(["list-clients"], ["client_activity", "client_name"]))?.client_name;
}
