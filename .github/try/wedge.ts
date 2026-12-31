// How long each browser tool waits, without a limit from outside, on a page that stopped answering and on a browser that did. Usage: bun wedge.ts <repo>
const repo = process.argv[2]!;
const { Client } = await import(`${repo}/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js`);
const { StdioClientTransport } = await import(`${repo}/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js`);
const { playwrightMcpServer } = await import(`${repo}/packages/browser/src/mcp.ts`);
const { mkdtempSync } = await import("node:fs");
const LIMIT = 100_000;
const page = `data:text/html,${encodeURIComponent("<h1>Results</h1><button>Go</button><script>setTimeout(()=>{while(true){}},4000)</script>")}`;
const plain = `data:text/html,${encodeURIComponent("<h1>Results</h1><button>Go</button>")}`;
async function one(kind: "page" | "browser", name: string, args: any) {
  const c = new Client({ name: "w", version: "0" });
  const dir = mkdtempSync("/tmp/w-");
  await c.connect(new StdioClientTransport({ ...playwrightMcpServer({ outputDir: dir }), env: process.env as any, stderr: "ignore" }));
  const call = (n: string, a: any) => c.callTool({ name: n, arguments: a }, undefined, { timeout: LIMIT });
  await call("browser_navigate", { url: kind === "page" ? page : plain });
  const snap: any = await call("browser_snapshot", {});
  if (args.target) args = { ...args, target: JSON.stringify(snap.content).match(/button \\"Go\\" \[ref=(\w+)\]/)?.[1] };
  const pids = kind === "browser" ? Bun.spawnSync(["pgrep", "-f", `chrome.*${JSON.stringify(snap) && ""}`]).stdout.toString().trim().split("\n") : [];
  void pids;
  await Bun.sleep(5000);
  if (kind === "browser") {
    // The browser of this server: the chrome processes under its process tree.
    const root = (c.transport as any).pid ?? (c.transport as any)._process?.pid;
    const tree = (p: string): string[] => { const k = Bun.spawnSync(["pgrep", "-P", p]).stdout.toString().trim().split("\n").filter(Boolean); return [...k, ...k.flatMap(tree)]; };
    const mine = tree(String(root)).filter((p) => /chrome/.test(Bun.spawnSync(["ps", "-o", "comm=", "-p", p]).stdout.toString()));
    for (const p of mine) process.kill(Number(p), "SIGSTOP");
    setTimeout(() => { for (const p of mine) try { process.kill(Number(p), "SIGCONT"); } catch {} }, LIMIT + 5000);
    if (!mine.length) console.log("no browser found to stop");
  }
  const t = Date.now();
  const r = await call(name, args).then((x: any) => `${x.isError ? "error" : "ok"} ${JSON.stringify(x.content).slice(0, 90)}`, (e: Error) => `NO ANSWER (${e.message.slice(0, 60)})`);
  console.log(`TRY ${kind} ${name} ${Math.round((Date.now() - t) / 1000)} s ${r}`);
}
const tools: [string, any][] = [["browser_snapshot", {}], ["browser_click", { element: "Go", target: "x" }], ["browser_press_key", { key: "End" }], ["browser_tabs", { action: "list" }], ["browser_take_screenshot", { type: "png" }], ["browser_wait_for", { time: 1 }], ["browser_navigate", { url: "data:text/html,<h1>Next</h1>" }]];
await Promise.all(tools.map(([n, a]) => one("page", n, a).catch((e) => console.log("TRY page", n, "failed", e.message))));
await Promise.all(tools.map(([n, a]) => one("browser", n, a).catch((e) => console.log("TRY browser", n, "failed", e.message))));
process.exit(0);
