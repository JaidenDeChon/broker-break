// How long the browser's tools wait on a page that stopped answering, without a limit from outside. Usage: bun wedge.ts <repo>
const repo = process.argv[2]!;
const { Client } = await import(`${repo}/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js`);
const { StdioClientTransport } = await import(`${repo}/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js`);
const { playwrightMcpServer } = await import(`${repo}/packages/browser/src/mcp.ts`);
const { mkdtempSync } = await import("node:fs");
const c = new Client({ name: "w", version: "0" });
await c.connect(new StdioClientTransport({ ...playwrightMcpServer({ outputDir: mkdtempSync("/tmp/w-") }), env: process.env as any, stderr: "inherit" }));
const call = async (name: string, args: any, timeout: number) => { const t = Date.now(); const r = await c.callTool({ name, arguments: args }, undefined, { timeout }).then((x: any) => (x.isError ? "error: " : "ok: ") + JSON.stringify(x.content).slice(0, 160), (e: Error) => `NO ANSWER: ${e.message}`); console.log(name, `${Date.now() - t} ms`, r); };
const page = `data:text/html,${encodeURIComponent("<h1>Results</h1><script>setTimeout(()=>{while(true){}},4000)</script>")}`;
await call("browser_navigate", { url: page }, 60_000);
await Bun.sleep(5000);
await call("browser_snapshot", {}, 90_000);
await call("browser_navigate", { url: "data:text/html,<h1>Next</h1>" }, 90_000);
await call("browser_snapshot", {}, 60_000);
await c.close(); process.exit(0);
