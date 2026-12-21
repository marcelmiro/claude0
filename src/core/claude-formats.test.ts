import { expect, test } from "bun:test";
import { claudeLoggedIn } from "./claude-formats";

test("claudeLoggedIn reads `claude auth status`, and anything else as logged out", () => {
  expect(claudeLoggedIn('{"loggedIn": true, "authMethod": "api_key_helper"}')).toBe(true);
  expect(claudeLoggedIn('{"loggedIn": false}')).toBe(false);
  expect(claudeLoggedIn('{"loggedIn": "true"}')).toBe(false);
  expect(claudeLoggedIn("Not logged in")).toBe(false);
  expect(claudeLoggedIn("")).toBe(false);
});
