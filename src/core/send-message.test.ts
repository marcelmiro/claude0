import { expect, test } from "bun:test";
import { interruptSession } from "./interrupt";
import { clearPaneInput, sendMessage } from "./send-message";

test("a session with no Claude running takes no keys", async () => {
  for (const act of [(id: string) => sendMessage(id, "hi"), interruptSession, clearPaneInput])
    expect(await act("ghost-session")).toEqual({ ok: false, reason: "no-pane" });
});
