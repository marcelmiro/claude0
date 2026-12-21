import { test, expect } from "bun:test";
import { quietCatches } from "./quiet-catches";

test("a catch that drops its error is flagged, by line", () => {
  const src = [
    "try { a(); } catch {}", // 1
    "try { a(); } catch (_e) { }", // 2
    "p.catch(() => null);", // 3
    "p.catch((_e: unknown) => null);", // 4
    "p.catch(_ => null);", // 5
    "p.catch(traceCatch);", // 6
    "p.catch((err: unknown) => traceCatch(err));", // 7
  ].join("\n");
  expect(quietCatches(src)).toEqual([1, 2, 3, 4, 5, 6, 7]);
});

test("a catch that binds and uses its error, or a comment mentioning one, is not flagged", () => {
  const src = [
    "try { a(); } catch (err) { traceCatch(err); }",
    "p.catch((err: unknown) => {",
    "  traceCatch(err);",
    "});",
    "// a bare catch {} used to sit here",
    "/* p.catch(() => null) */",
    "/*",
    "  catch {",
    "*/",
    'const url = "https://example.com/catch";',
  ].join("\n");
  expect(quietCatches(src)).toEqual([]);
});
