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
    "try { a(); } catch (_err: unknown) {}", // 8
    "p.catch((_e: Error | null) => 0);", // 9
    "p.catch(function () { return 0; });", // 10
    "p.catch(unknownPr);", // 11
    "p.catch(", // 12: the handler starts on the next line
    "  () => null,",
    ");",
  ].join("\n");
  expect(quietCatches(src)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
});

test("a catch that binds and uses its error, or a comment mentioning one, is not flagged", () => {
  const src = [
    "try { a(); } catch (err) { traceCatch(err); }",
    "p.catch((err: unknown) => {",
    "  traceCatch(err);",
    "});",
    "p.catch(async (err: unknown) => {",
    "p.catch(e => log(e));",
    "p.catch(",
    "  (err: unknown) => log(err),",
    ");",
    "// a bare catch {} used to sit here",
    "/* p.catch(() => null) */",
    "/*",
    "  catch {",
    "*/",
    'const url = "https://example.com/catch";',
  ].join("\n");
  expect(quietCatches(src)).toEqual([]);
});

test("a comment opener or a catch inside a literal neither hides code nor counts as one", () => {
  const src = [
    'const glob = new Bun.Glob("*/*.md");', // 1: a `/*` in a string opens no comment
    "try { a(); } catch {}", // 2
    'const msg = "catch {";', // 3
    "const t = `catch { ${p.catch(() => 0)} }`;", // 4: template text is skipped, its interpolation is code
    "const re = /\\/\\*/;", // 5: a regex literal holding /*
    "try { b(); } catch {}", // 6
    "const half = total / 2; // catch {", // 7: division, then a comment
    "try { c(); } catch {}", // 8
  ].join("\n");
  expect(quietCatches(src)).toEqual([2, 4, 6, 8]);
});
