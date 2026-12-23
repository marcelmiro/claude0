import { expect, test } from "bun:test";
import { projectDirName, projectDirNames } from "./project-dir";

test("a worktree's dotted path encodes the way Claude Code names its folder", () => {
  expect(projectDirName("/home/u/dev/repo/.claude/worktrees/x")).toBe("-home-u-dev-repo--claude-worktrees-x");
  expect(projectDirName("/Users/u/my_repo")).toBe("-Users-u-my-repo");
});

test("lookups also try the folder older Claude versions wrote (only '/' encoded)", () => {
  expect(projectDirNames("/home/u/.dotfiles")).toEqual(["-home-u--dotfiles", "-home-u-.dotfiles"]);
  expect(projectDirNames("/home/u/repo")).toEqual(["-home-u-repo"]);
});
