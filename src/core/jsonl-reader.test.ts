import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { completeLines, jsonlLines, linesNewestFirst } from "./jsonl-reader";

const temp = async (text: string) => {
  const path = join(tmpdir(), `c0-lines-${process.pid}-${Math.random().toString(36).slice(2)}.jsonl`);
  await Bun.write(path, text);
  return path;
};

test("jsonlLines yields every line exactly, whatever the chunks cut, with or without a final newline", async () => {
  // Multi-byte characters straddle chunk boundaries, and a pasted image makes one line tens of MB.
  const lines = Array.from({ length: 20_000 }, (_, i) => JSON.stringify({ i, text: `héllo — ⚡日本語テキスト ${i} 🚀` }));
  lines.splice(100, 0, JSON.stringify({ image: "⚡a".repeat(400_000) }), "");
  for (const tail of ["", "\n"]) {
    const got = await Array.fromAsync(jsonlLines(await temp(lines.join("\n") + tail)));
    expect(got.length).toBe(lines.length);
    expect(got.findIndex((line, i) => line !== lines[i])).toBe(-1);
  }
});

describe("completeLines", () => {
  test("leaves a half-written line for the pass that starts at the last `end`", async () => {
    const path = await temp('{"a":"é"}\n{"b":');
    const read = async (from = 0) => {
      const got: string[] = [];
      let next = from;
      for await (const { line, end } of completeLines(path, { from })) {
        got.push(line);
        next = end;
      }
      return { got, next };
    };
    const first = await read();
    expect(first).toEqual({ got: ['{"a":"é"}'], next: 11 });
    await Bun.write(path, '{"a":"é"}\n{"b":2}\n');
    expect(await read(first.next)).toEqual({ got: ['{"b":2}'], next: 19 });
  });

  test("joins a line split over many chunks, skips over-long ones, and stops at `to`", async () => {
    const long = "é".repeat(200_000);
    const path = await temp(`{"a":1}\n${long}\n{"c":3}\n{"d":4}\n`);
    const lines = async (opts: { to?: number; maxBytes?: number }) => (await Array.fromAsync(completeLines(path, opts))).map((l) => l.line);
    expect(await lines({})).toEqual(['{"a":1}', long, '{"c":3}', '{"d":4}']);
    expect(await lines({ maxBytes: 1024 })).toEqual(['{"a":1}', '{"c":3}', '{"d":4}']);
    expect(await lines({ to: 12 })).toEqual(['{"a":1}']);
  });
});

test("completeLines empties an image's bytes and nothing else, however many a line holds, unless asked for them", async () => {
  const data = "iVBOR".repeat(1000);
  const line = (bytes: string) =>
    JSON.stringify({
      note: `"data":"${"x".repeat(2000)}"`, // quoted text, not a key
      content: [{ source: { media_type: "image/png", data: bytes } }, { text: "é" }, { source: { data: bytes } }],
      toolUseResult: { file: { base64: bytes, type: "image/png" } },
      input: { data: `${"y".repeat(2000)} "quoted" text` },
    });
  const path = await temp(`${line(data)}\n{"b":1}\n`);
  const read = async (images: boolean) => (await Array.fromAsync(completeLines(path, { images }))).map((l) => l.line);
  expect(await read(false)).toEqual([line(""), '{"b":1}']);
  expect(await read(true)).toEqual([line(data), '{"b":1}']);
});

describe("linesNewestFirst", () => {
  test("yields the file's lines in reverse, whatever they straddle", async () => {
    // Lines from empty to several windows long, of multi-byte characters.
    const lines = Array.from({ length: 300 }, (_, i) => `${i}:${"é日🚀".repeat((i * 37) % 900)}`);
    lines[150] = "é".repeat(150_000);
    for (const tail of ["", "\n"]) {
      const path = await temp(lines.join("\n") + tail);
      expect([...linesNewestFirst(path)]).toEqual(lines.toReversed());
    }
  });

  test("a bound drops the line it cuts; a missing file has no lines", async () => {
    const path = await temp("first\nsecond\nthird\n");
    expect([...linesNewestFirst(path, 10)]).toEqual(["third"]);
    expect([...linesNewestFirst(`${path}.gone`)]).toEqual([]);
  });
});
