import "../../test/helpers/home";
import { describe, expect, test } from "bun:test";
import {
  AUDIO_DIR,
  LEARNED_PATH,
  audioExt,
  buildContext,
  corrections,
  forgetCorrections,
  guardCleanup,
  keepDictationAudio,
  mergeCorrections,
  readLearned,
  recordCorrections,
  rememberDictation,
  takeDictation,
  transcribe,
} from "./dictation";
import type { TranscriptTurn } from "../types";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const MP4 = [0, 0, 0, 0x18, ...new TextEncoder().encode("ftypmp42")];

test("audioExt recognises what Safari and Chrome record, not the 5-byte WebM tail Safari once sent", () => {
  const ext = (...head: number[]) => audioExt(new Uint8Array([...head, ...new Array<number>(12).fill(0)].slice(0, 12)));
  expect(ext(0x1a, 0x45, 0xdf, 0xa3)).toBe("webm");
  expect(ext(...MP4)).toBe("mp4");
  expect(ext(0x49, 0x44, 0x33)).toBe("mp3");
  expect(ext(0x1c, 0x53, 0xbb, 0x6b, 0x80)).toBeNull();
});

describe("guardCleanup", () => {
  const offered =
    "TUI offers a global option only. Can you test out this Chat with me option to check out what JSONL stores and how it works internally to copy it for portkey?";
  const incidents = "Can you check the betterstack incidents and tell me which are open?";

  test("a cleanup that fixes terms, fillers, false starts, digits and spoken lists is kept", () => {
    const kept: Record<string, [raw: string, cleaned: string]> = {
      "a term fix": [offered, offered.replace("portkey", "Portkey")],
      "fillers, a false start and spoken list markers gone": [
        "Um, questions. Number one is, are you using the correct styles the same way as the plus icon? The correct styles for the button, for the microphone button, has this plus icon to the left of the message input box. Two is, have you reviewed the UI UX on the microphone button to make it good enough? And three is, what model are you using for Claude Dash P?",
        "Questions:\n1. Are you using the correct styles the same way as the plus icon? The correct styles for the microphone button as the plus icon to the left of the message input box.\n2. Have you reviewed the UI/UX on the microphone button to make it good enough?\n3. What model are you using for claude -p?",
      ],
      "term fixes, 'iff' and a list in a short dictation": [
        "Um, so two things. Number one is, can you check the Betsec incidents? And two is, run the PR triage skill if and only if CI is green.",
        "Two things:\n1. Can you check the betterstack incidents?\n2. Run the pr-triage skill iff CI is green.",
      ],
      "a multi-word term fix": [
        "Run the PR triage skill if and only if CI is green for Claude Dash P.",
        "Run the pr-triage skill iff CI is green for claude -p.",
      ],
      "nothing but spoken digits": ["Two one oh four.", "2104"],
      "spoken digits in a sentence": ["Merge PR six seven eight nine now.", "Merge PR 6789 now."],
    };
    for (const [name, [raw, cleaned]] of Object.entries(kept))
      expect([name, guardCleanup(raw, cleaned)]).toEqual([name, { final: cleaned, guarded: false }]);
  });

  test("a cleanup that lost or added content is discarded for the raw transcript", () => {
    const discarded: Record<string, [raw: string, cleaned: string]> = {
      "a sentence dropped": [offered, offered.replace("TUI offers a global option only. ", "")],
      "an answer instead of the message": [incidents, "Sure — I'll check them now."],
      "a reply after the intact message": [incidents, `${incidents}\n\nSure, I'll look at them now and report back.`],
      "nothing left": ["run the tests", "  "],
    };
    for (const [name, [raw, cleaned]] of Object.entries(discarded))
      expect([name, guardCleanup(raw, cleaned)]).toEqual([name, { final: raw, guarded: true }]);
  });
});

describe("buildContext", () => {
  test("corrected terms lead, then the session's, then personal ones; recent prose stays in turn order", () => {
    const turns: TranscriptTurn[] = [
      { role: "user", content: [{ type: "text", text: "add LinkedIn identifiers to the DNC table" }] },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "t1", name: "Edit", input: { file_path: "/repo/src/core/dnc-sync.ts" } },
          { type: "text", text: "Done — dnc-sync.ts now derives contacts." },
        ],
      },
    ];
    const terms = ["betterstack", "throxy", "dnc-linkedin", "pr-triage", "dnc-sync.ts", "Maestro", "EmailBison"];
    expect(
      buildContext({
        repo: "throxy",
        branch: "dnc-linkedin",
        skills: ["pr-triage"],
        turns,
        personal: ["Maestro", "EmailBison", "throxy"],
        learned: [{ heard: "Betsec", meant: "betterstack", count: 1, at: 1 }],
      }),
    ).toEqual({
      vocab: terms,
      sttVocab: terms,
      recent: "user: add LinkedIn identifiers to the DNC table\n\nassistant: Done — dnc-sync.ts now derives contacts.",
      mishearings: ["Betsec → betterstack"],
    });
  });

  test("the transcription vocabulary is capped; cleanup's is not", () => {
    const personal = Array.from({ length: 300 }, (_, i) => `term${i}`);
    const big = buildContext({ skills: [], turns: [], personal });
    expect(big.sttVocab.length).toBe(120);
    expect(big.vocab.length).toBe(300);
  });
});

describe("corrections", () => {
  test("only a short look-alike swap typed over the dictation is a mis-heard term", () => {
    expect(
      corrections(
        "Can you check and handle the Betsec incidents that have just appeared?",
        "Can you check and handle the betterstack incidents that have just appeared?",
      ),
    ).toEqual([{ heard: "Betsec", meant: "betterstack" }]);
    const ownEdits: Record<string, [dictated: string, sent: string]> = {
      "an addition": ["run the tests", "run the tests, then open a PR"],
      "case and punctuation": ["portkey works.", "Portkey works"],
      "a tense": ["I think it works, but", "I think it worked, but"],
      "a plural": ["the test passes now", "the tests passed now"],
      "a prefix": ["start loading the images", "start pre-loading the images"],
      "a prefix with no hyphen": ["launch agents for it", "launch subagents for it"],
      "a long rewrite": ["we should probably move this over to the other service", "we should merge it"],
      "a restructuring into a list": [
        "Um, questions. Number one is, are you using the right styles? The correct styles for the button, for the microphone button, has this plus icon. And three is, what model are you using?",
        "questions:\n1. are you using the right styles? That is the correct styles for the microphone button as the plus icon.\n3. what model are you using?",
      ],
    };
    for (const [name, [dictated, sent]] of Object.entries(ownEdits)) expect([name, corrections(dictated, sent)]).toEqual([name, []]);
  });

  test("a repeat counts up; the notice lists only new pairs, so its Undo can't delete a kept rule", () => {
    mkdirSync(dirname(LEARNED_PATH), { recursive: true });
    const earlier = [
      { heard: "Betsec", meant: "betterstack" },
      { heard: "Pettystack", meant: "betterstack" },
    ];
    writeFileSync(LEARNED_PATH, JSON.stringify({ corrections: mergeCorrections([], earlier, 1) }));
    const learned = () => readLearned().map((c) => [c.heard, c.count]);

    const notice = recordCorrections([
      { heard: "betsec", meant: "BetterStack" },
      { heard: "Airtio", meant: "Attio" },
    ]);
    expect(notice).toEqual([{ heard: "Airtio", meant: "Attio" }]);
    expect(learned()).toEqual([
      ["betsec", 2],
      ["Airtio", 1],
      ["Pettystack", 1],
    ]);

    expect(forgetCorrections([{ heard: "airtio", meant: "attio" }])).toBe(true);
    expect(learned()).toEqual([
      ["betsec", 2],
      ["Pettystack", 1],
    ]);
  });

  test("an Undo whose write fails says so, so the notice can't claim it forgot", () => {
    rmSync(dirname(LEARNED_PATH), { recursive: true, force: true });
    writeFileSync(dirname(LEARNED_PATH), "not a dir");
    try {
      expect(forgetCorrections([{ heard: "Betsec", meant: "betterstack" }])).toBe(false);
    } finally {
      rmSync(dirname(LEARNED_PATH), { force: true });
      mkdirSync(dirname(LEARNED_PATH), { recursive: true });
    }
  });
});

test("a transcription waits for its cleanup once, and for ten minutes", () => {
  const take = { sessionId: "s1", raw: "hello", ctx: { vocab: [], sttVocab: [], recent: "", mishearings: [] }, mic: "" };
  const minutes = (n: number) => n * 60_000;
  const expired = rememberDictation(take, 0);
  const kept = rememberDictation(take, minutes(2));
  rememberDictation(take, minutes(11));
  expect(takeDictation(expired)).toBeNull();
  expect(takeDictation(kept)?.raw).toBe("hello");
  expect(takeDictation(kept)).toBeNull();
});

test("transcribe pins the language to English: a two-word take once came back as Vietnamese", async () => {
  const real = globalThis.fetch;
  let sent: FormData | null = null;
  globalThis.fetch = Object.assign(
    async (_url: string | URL | Request, init?: RequestInit) => {
      sent = init?.body instanceof FormData ? init.body : null;
      return new Response(JSON.stringify({ text: "Deploy now." }));
    },
    { preconnect: real.preconnect },
  );
  try {
    const audio = new Blob([new Uint8Array(MP4)]);
    const ctx = buildContext({ skills: [], turns: [], personal: [] });
    expect(await transcribe(audio, ctx, "k")).toEqual({ text: "Deploy now." });
    expect(sent!.get("language")).toBe("en");
  } finally {
    globalThis.fetch = real;
  }
});

test("keepDictationAudio keeps a take's recording under its id, only the newest few", async () => {
  rmSync(AUDIO_DIR, { recursive: true, force: true });
  const mp4 = new Blob([new Uint8Array(MP4)]);
  for (const id of ["a", "b", "c"]) {
    await keepDictationAudio(id, mp4, 2);
    await Bun.sleep(5);
  }
  await keepDictationAudio("junk", new Blob([new Uint8Array(12)]), 2);
  expect(readdirSync(AUDIO_DIR).sort()).toEqual(["b.mp4", "c.mp4"]);
});
