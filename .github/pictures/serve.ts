// Demo data for pictures. Usage: bun serve.ts <repo> <port> <before|after>
const [repo, port, which] = process.argv.slice(2) as [string, string, string];
const after = which === "after";
const core = await import(`${repo}/packages/core/src/index.ts`);
const { createApp } = await import(`${repo}/packages/server/src/app.ts`);
const { mkdtempSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const root = mkdtempSync(join(tmpdir(), "bb-demo-"));
const paths = { dataDir: join(root, "data"), keyFile: join(root, "s", "vault.key"), unlockedKeyFile: join(root, "r", "vault.key") };
await core.initialize(paths, { actor: "demo" });
const ctx = await core.openContext(paths, "dashboard");
core.syncCatalogIfChanged(ctx);
const { id } = core.addPerson(ctx, { displayName: "Jane", jurisdiction: "AZ", consent: true, identifiers: [{ kind: "name", value: "Jane Example" }, { kind: "city", value: "Tempe, AZ" }] });
core.setOptOutEmail(ctx, id, "jane.optout@example.com");
core.setMailbox(ctx, id, { host: "imap.example.com", port: 993, user: "jane", password: "pw", secure: true, send: { host: "smtp.example.com", port: 465, secure: true } });
core.setAutopilot(ctx, true);
core.finishSetup(ctx);
const seen = () => core.helperCheckIn(ctx, { os: "mac", version: after ? "5" : "4" });
seen(); setInterval(seen, 20_000);
core.setHostBrowser(ctx, true);
/** A run: some jobs done, one on a site with an ad wall, and one it never finished. */
const run = (outcome: string, note: string) => {
  const runId = core.startAgentRun(ctx, { actor: "claude-code", provider: "claude" });
  const log = new core.RunLog(ctx, runId);
  log.note("Started with claude"); log.note("Opened Chrome on your computer");
  let n = 0;
  const call = (tool: string, args: any, answer: any, isError = false) => { const c = `c${n++}`; log.call(c, tool, args); log.result(c, typeof answer === "string" ? answer : JSON.stringify(answer), isError); };
  const agent = { ...ctx, actor: "claude-code" };
  const job = (report: any) => {
    const next = core.nextJob(agent, { kind: "scan" });
    core.addRunJob(ctx, runId, next.job.id);
    call("next_job", {}, next);
    const domain = next.job.broker.domain;
    call("browser_navigate", { url: `https://${domain}/` }, "ok");
    call("browser_snapshot", {}, "ok");
    if (!report) { log.call(`c${n++}`, "browser_click", {}); return; }
    log.message(report.say);
    call("report_job", { job: next.job.id, result: report.r.result }, core.reportJob(agent, next.job.id, report.r));
  };
  job({ say: "No listing here.", r: { result: "not_found" } });
  job({ say: "No listing here.", r: { result: "not_found" } });
  job({ say: "The site kept its results behind an ad.", r: { result: "blocked", botCheck: { vendor: "site", kind: after ? "ad_wall" : "other" } } });
  job(null);
  if (after) log.note("Hid the ad wall on 1 site", 'smartbackgroundchecks.com: dialog: "Unlock more content Take action to continue accessing the content on this site". It came back, and was hidden 3 times');
  log.note(note);
  core.finishAgentRun(ctx, runId, { usage: { ...core.emptyUsage(), input: 48_000, output: 3_100, cached: 31_000, reported: true }, outcome });
  return runId;
};
const runId = after
  ? run("stuck", "Nothing happened for 10 minutes, so the run was ended and its browser closed")
  : run("timeout", "Reached its time limit and was stopped");
const minutes = after ? 14 : 60;
ctx.db.update(core.schema.agentRun).set({ startedAt: new Date(Date.now() - minutes * 60_000).toISOString() }).run();
const app = createApp(ctx, { webDir: `${repo}/packages/web/dist` });
Bun.serve({ port: Number(port), hostname: "127.0.0.1", fetch: (r: Request) => (new URL(r.url).pathname === "/demo/run" ? new Response(runId) : app.fetch(r)) });
console.log("ready", port);
