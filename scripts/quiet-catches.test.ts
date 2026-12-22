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

test("a catch that traces its error, or a comment mentioning one, is not flagged", () => {
  const src = [
    "try { a(); } catch (err) { traceCatch(err); }",
    "p.catch((err: unknown) => {",
    "  traceCatch(err);",
    "});",
    "p.catch(async (err: unknown) => {",
    "  traceCatch(err);",
    "});",
    "p.catch(e => { traceCatch(e); return log(e); });",
    "p.catch(",
    "  (err: unknown) => {",
    "    traceCatch(err);",
    "  },",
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

test("a catch that binds and inspects its error but neither traces nor only rethrows is flagged", () => {
  const src = [
    "try { a(); } catch (e) { if (!(e instanceof DeadlineError)) throw e; return retry(); }", // 1: retries untraced
    "try { a(); } catch (err) { log(String(err)); }", // 2: logged elsewhere, not traced
    "try { a(); } catch (err) { await cleanup(); throw err; }", // 3: only rethrows
    'try { a(); } catch (err) { throw new Error("wrapped", { cause: err }); }', // 4: only rethrows
    "try { a(); } catch (err) {", // 5: traced
    "  traceCatch(err);",
    "  return null;",
    "}",
    "p.then((v) => v, () => 0);", // 9: a silent rejection handler
    "p.then(ok, (err: unknown) => {", // 10: traced
    "  traceCatch(err);",
    "});",
    "p.then(start, start);", // 13: a function reference drops it
    "new Promise((resolve, reject) => p.then(resolve, (e) => reject(e)));", // 14: passed to reject
    "p.catch((e) => done(e));", // 15: handed on, not traced
    "p.then((v) => v);", // 16: no rejection handler at all
    "try { a(); } catch (outer) { try { b(); } catch (inner) { traceCatch(inner); } return null; }", // 17: only the nested one traces
    "p.catch((e) => { if (e instanceof X) throw e; return null; });", // 18: rethrows only some
    "p.then(ok, (e) => reject(new Error('x')));", // 19: rejects a different error
    "p.catch((e) => { traceCatch(other); return 0; });", // 20: traces something else
    "try { a(); } catch (outer) { await p.catch((inner) => { traceCatch(inner); return 0; }); return null; }", // 21: only the nested handler traces
    "p.catch((e) => { clearTimeout(t); reject(e); });", // 22: passed to reject
    "p.catch((e) => { throw wrap(e); });", // 23: only rethrows
    'p.then(ok, (err: unknown): Status => { traceCatch(err); return { status: "ready" }; });', // 24: a return type
  ].join("\n");
  expect(quietCatches(src)).toEqual([1, 2, 9, 13, 15, 17, 18, 19, 20, 21]);
});

test("an error callback that drops its error is flagged; one that traces, rejects or rethrows it is not", () => {
  const src = [
    "Bun.connect({ socket: { error() { resolve(); } } });", // 1: no error parameter
    "Bun.listen({ socket: { error(_s, _err) {} } });", // 2: ignores it
    "Bun.connect({ socket: { error: (_s, e) => done(e) } });", // 3: handed on, not traced
    'watcher.on("error", (e) => { console.error(e); });', // 4: logged, not traced
    "proc.once('error', () => resolve());", // 5: no error parameter
    "Bun.connect({ socket: {", // 6: traced
    "  error(_s, err) {",
    "    traceCatch(err);",
    "  },",
    "} });",
    "Bun.connect({ socket: { error: (_s, e) => { clearTimeout(t); reject(e); } } });", // 11: passed to reject
    'watcher.on("error", (e) => { traceCatch(e); watcher.close(); });', // 12: traced
    "proc.on('error', (e) => { throw e; });", // 13: only rethrows
    'emitter.on("data", () => {});', // 14: not an error event
    "console.error(x);", // 15: a call, not a callback
    'const opts = { error: "boom" };', // 16: not a function
    "Bun.listen({ socket: { error(_s, err: Error): void { traceCatch(err); } } });", // 17: a return type
    "Bun.connect({ socket: { error: function (_s, e) {} } });", // 18: a function expression dropping it
    "Bun.connect({ socket: { error: function (_s, e) { traceCatch(e); } } });", // 19: traced
    "Bun.connect({ socket: { error: function onErr(_s, e) {} } });", // 20: a named function expression dropping it
    'proc.on("error", function (e) { traceCatch(e); });', // 21: a traced function listener
  ].join("\n");
  expect(quietCatches(src)).toEqual([1, 2, 3, 4, 5, 18, 20]);
});

test("a tracer's own catches are not flagged; the same catch anywhere else is", () => {
  const src = [
    "function traceCatch(err) {", // 1
    "  try {",
    "    fetch('/client/caught').catch(() => {});", // 3: inside the tracer
    "  } catch {", // 4: inside the tracer
    "  }",
    "}",
    "function other() {",
    "  try { a(); } catch {}", // 8: flagged
    "}",
  ].join("\n");
  expect(quietCatches(src)).toEqual([8]);
});
