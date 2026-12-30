import { expect, test } from "bun:test";
import { upCountByIndex } from "./transcript.js";

const prompt = (text: string) => ({ role: "user" as const, content: [{ type: "text" as const, text }] });
const reply = { role: "assistant" as const, content: [{ type: "text" as const, text: "ok" }] };
const command = (c: string) => ({ role: "user" as const, content: [], command: c });

test("a rewind counts the commands in the thread, as Claude's picker does", () => {
  const turns = [prompt("one"), reply, command("/effort low"), command("/model haiku"), command("/a-skill"), reply, prompt("two"), reply];
  expect(upCountByIndex(turns).get(0)).toBe(5);
});

test("a rewind skips a prompt interrupted before its first token", () => {
  const turns = [prompt("one"), reply, prompt("cut"), command("/effort low"), prompt("two"), reply];
  expect(upCountByIndex(turns).get(0)).toBe(3);
  expect(upCountByIndex(turns).has(2)).toBe(false);
});
