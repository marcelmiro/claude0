// PROTOTYPE: serves the comparison board. bun proto-board/serve.ts → http://127.0.0.6:8485
const dir = import.meta.dir;
Bun.serve({
  hostname: "127.0.0.6",
  port: 8485,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    const file = Bun.file(`${dir}${path === "/" ? "/index.html" : path}`);
    if (path.includes("..") || !(await file.exists())) return new Response("not found", { status: 404 });
    return new Response(file, { headers: { "cache-control": "no-cache" } });
  },
});
console.error("board on http://127.0.0.6:8485");
