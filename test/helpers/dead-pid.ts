/** The pid of a process that has exited, which is what a killed hook leaves in its `pending/*.json` marker. */
export async function deadPid(): Promise<number> {
  const proc = Bun.spawn(["true"]);
  await proc.exited;
  return proc.pid;
}
