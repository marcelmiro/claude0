/**
 * Claude Code's folder under `~/.claude/projects/` for a cwd: every non-alphanumeric
 * character becomes "-", so `/home/u/repo/.claude/worktrees/x` is
 * `-home-u-repo--claude-worktrees-x`. Write and look up transcripts only through this.
 */
export function projectDirName(path: string): string {
  return path.replace(/[^a-zA-Z0-9]/g, "-");
}

/**
 * Every folder a cwd's transcripts may sit in: today's name, then the one older Claude
 * versions wrote, which turned only "/" into "-" (`-home-u-.dotfiles`). Both still sit on disk.
 */
export function projectDirNames(path: string): string[] {
  return [...new Set([projectDirName(path), path.replace(/\//g, "-")])];
}
