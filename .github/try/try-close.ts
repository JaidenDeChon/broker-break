// The real helper and the real Google Chrome, with a stand-in app. A page in Chrome stops answering each time.
// Usage: bun try-close.ts <repo>
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const repo = process.argv[2]!;
const win = process.platform === "win32";
const bin = join(tmpdir(), "bb-bin");
mkdirSync(bin, { recursive: true });
if (win) writeFileSync(join(bin, "docker.cmd"), "@echo 127.0.0.1:14321\r\n");
else { writeFileSync(join(bin, "docker"), "#!/bin/sh\necho 127.0.0.1:14321\n"); chmodSync(join(bin, "docker"), 0o755); }
mkdirSync(join(repo, "secrets"), { recursive: true });
writeFileSync(join(repo, "secrets", "helper_token"), "token");
const PORT = 23456;
let job: { id: string; state: string } | null = null, handed = false, logs = "";
let server: ReturnType<typeof Bun.serve> | null = null;
const app = () => { server = Bun.serve({ port: 4321, hostname: "127.0.0.1", async fetch(r) {
  const u = new URL(r.url);
  if (u.pathname.endsWith("/check-in")) { if (job && !handed) { handed = true; return Response.json({ job: { id: job.id, action: "browser" } }); } return Response.json({ job: null }); }
  if (u.pathname.endsWith("/plan")) return new Response(`port ${PORT}\nminutes 30\n`);
  logs = await r.text();
  return Response.json(job ?? {});
} }); };
const helper = () => win
  ? Bun.spawn(["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(repo, "scripts", "helper.ps1"), "run"], { env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^path$/i.test(k))), Path: `${bin};${process.env.PATH ?? process.env.Path}` }, stdout: "inherit", stderr: "inherit" })
  : Bun.spawn(["sh", join(repo, "scripts", "helper.sh"), "run"], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, stdout: "inherit", stderr: "inherit" });
const chromes = () => win
  ? Number(Bun.spawnSync(["powershell", "-NoProfile", "-Command", "@(Get-CimInstance Win32_Process -Filter \"Name = 'chrome.exe'\" | Where-Object { $_.CommandLine -like '*Host browser*' }).Count"]).stdout.toString().trim())
  : Bun.spawnSync(["pgrep", "-f", "user-data-dir=.*Host browser"]).stdout.toString().trim().split("\n").filter(Boolean).length;
const until = async (what: () => boolean | Promise<boolean>, s: number, why: string) => { const t = Date.now(); while (Date.now() - t < s * 1000) { if (await what()) return Math.round((Date.now() - t) / 1000); await Bun.sleep(1000); } throw new Error(`${why}: waited ${s} s. ${logs}`); };
const answers = async () => { try { return (await fetch(`http://127.0.0.1:${PORT}/json/version`, { signal: AbortSignal.timeout(2000) })).ok; } catch { return false; } };
/** Opens a page that never gives the browser its turn back, and asks before it's left. */
const wedge = async () => {
  const html = "<title>x</title><script>onbeforeunload=e=>{e.preventDefault();return 'stay'}</script>";
  const t = await (await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent("data:text/html," + encodeURIComponent(html))}`, { method: "PUT" })).json() as any;
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  ws.send(JSON.stringify({ id: 1, method: "Input.dispatchMouseEvent", params: { type: "mousePressed", x: 5, y: 5, button: "left", clickCount: 1 } }));
  await Bun.sleep(300);
  let back = false; ws.onmessage = (m) => { if (JSON.parse(String(m.data)).id === 2) back = true; };
  ws.send(JSON.stringify({ id: 2, method: "Runtime.evaluate", params: { expression: "while(true){}" } }));
  await Bun.sleep(1500);
  console.log("  the page answers:", back);
};
const start = async (n: number) => { handed = false; job = { id: `0000-${n}`, state: "running" }; await until(answers, 60, "Chrome didn't open"); await wedge(); console.log(`  open: ${chromes()} processes`); };
const results: Record<string, number> = {};
let h = helper();
try {
  app();
  console.log("1. The run is gone, and the app says so");
  await start(1); job!.state = "failed";
  results.runGone = await until(() => chromes() === 0, 60, "Chrome stayed open");
  await Bun.sleep(8000);
  console.log("2. The app stops answering (2 minutes)");
  await start(2); server!.stop(true);
  results.appGone = await until(() => chromes() === 0, 240, "Chrome stayed open");
  await Bun.sleep(3000); app();
  console.log("3. The helper is killed, and starts again");
  await until(() => logs.includes("Chrome closed"), 60, "no last report").catch(() => {});
  await Bun.sleep(5000); await start(3);
  h.kill("SIGKILL"); await h.exited; job = null;
  await Bun.sleep(3000); console.log(`  left open: ${chromes()} processes`);
  h = helper();
  results.helperKilled = await until(() => chromes() === 0, 90, "Chrome stayed open");
  console.log("RESULT", JSON.stringify(results));
} finally { h.kill("SIGKILL"); server?.stop(true); }
process.exit(0);
