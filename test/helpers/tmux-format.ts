/**
 * Expands a tmux `-F` format the way tmux prints it, so a parser test runs against the real format
 * constant: reorder the format without updating its parser and the test fails.
 */
export function expandFormat(format: string, vars: Record<string, string>): string {
  return format.replace(/#\{(\w+)\}/g, (_, name: string) => {
    const value = vars[name];
    if (value === undefined) throw new Error(`expandFormat: no value for #{${name}}`);
    return value;
  });
}
