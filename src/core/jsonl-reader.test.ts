import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { completeLines, jsonlLines, linesNewestFirst } from "./jsonl-reader";

async function collect(path: string): Promise<string[]> {
  const out: string[] = [];
  for await (const line of jsonlLines(path)) out.push(line);
  return out;
}

describe("jsonlLines", () => {
  test("round-trips lines exactly, including multi-byte characters split across chunk boundaries", async () => {
    // Big enough to guarantee multiple stream chunks, with multi-byte characters
    // densely packed so some inevitably straddle a chunk boundary.
    const lines: string[] = [];
    for (let i = 0; i < 20_000; i++) {
      lines.push(JSON.stringify({ i, text: `héllo — ⚡日本語テキスト ${i} 🚀` }));
    }
    const path = join(tmpdir(), `jsonl-lines-${Date.now()}.jsonl`);
    await Bun.write(path, lines.join("\n") + "\n");
    const got = await collect(path);
    // A trailing newline yields no final empty line (the empty carry is dropped).
    expect(got.length).toBe(lines.length);
    expect(got[0]).toBe(lines[0]);
    expect(got[12345]).toBe(lines[12345]);
    expect(got[lines.length - 1]).toBe(lines[lines.length - 1]);
  });

  test("a line spanning many chunks comes back whole, with its neighbours and blank lines intact", async () => {
    // A pasted image makes one transcript line tens of MB: it arrives in hundreds of chunks.
    const big = JSON.stringify({ image: "⚡a".repeat(400_000) });
    const path = join(tmpdir(), `jsonl-big-${Date.now()}.jsonl`);
    await Bun.write(path, `{"a":1}\n${big}\n\n{"b":2}\n`);
    const got = await collect(path);
    expect(got.length).toBe(4);
    expect(got[0]).toBe('{"a":1}');
    expect(got[1] === big).toBe(true);
    expect(got.slice(2)).toEqual(["", '{"b":2}']);
  });

  test("yields a final line with no trailing newline", async () => {
    const path = join(tmpdir(), `jsonl-tail-${Date.now()}.jsonl`);
    await Bun.write(path, '{"a":1}\n{"b":2}');
    expect(await collect(path)).toEqual(['{"a":1}', '{"b":2}']);
  });

  test("early break stops the read without hanging", async () => {
    const path = join(tmpdir(), `jsonl-break-${Date.now()}.jsonl`);
    await Bun.write(path, Array.from({ length: 50_000 }, (_, i) => `{"i":${i}}`).join("\n"));
    let first = "";
    for await (const line of jsonlLines(path)) {
      first = line;
      break;
    }
    expect(first).toBe('{"i":0}');
  });

  test("missing file throws (callers catch and fall back)", async () => {
    await expect(collect(join(tmpdir(), "jsonl-nope-does-not-exist.jsonl"))).rejects.toThrow();
  });
});

const temp = async (text: string) => {
  const path = join(tmpdir(), `c0-lines-${process.pid}-${Math.random().toString(36).slice(2)}.jsonl`);
  await Bun.write(path, text);
  return path;
};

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
