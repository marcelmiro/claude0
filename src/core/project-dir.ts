/**
 * Claude Code's folder under `~/.claude/projects/` for a cwd: `/home/u/repo/.claude/worktrees/x` is
 * `-home-u-repo--claude-worktrees-x`. Write and look up transcripts only through this.
 */
export function projectDirName(path: string): string {
  return path.replace(/[^a-zA-Z0-9]/g, "-");
}

/** Older Claude versions turned only "/" into "-" (`-home-u-.dotfiles`), and those folders are still on disk. */
export function projectDirNames(path: string): string[] {
  return [...new Set([projectDirName(path), path.replace(/\//g, "-")])];
}
