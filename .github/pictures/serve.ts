// Demo data and a fake sender for pictures. Usage: bun serve.ts <repo> <port> <scenario>
const [repo, port, scenario] = process.argv.slice(2) as [string, string, string];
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
const { schema } = core;
const db = ctx.db;
const slugs = db.select().from(schema.broker).all().filter((b: any) => b.inCatalog && b.category === "people_search").map((b: any) => b.slug);
let n = 0;
const nid = (p: string) => core.newId?.(p) ?? `${p}_demo${n++}`;
const HOUR = 3_600_000, DAY = 24 * HOUR;
const now = Date.now();
const people = [["Jane", 9], ["Sam", 5]] as const;
for (const [name, count] of people) {
  const { id } = core.addPerson(ctx, { displayName: name, jurisdiction: "AZ", consent: true, identifiers: [{ kind: "name", value: `${name} Example` }, { kind: "city", value: "Tempe, AZ" }] });
  core.setOptOutEmail(ctx, id, `${name.toLowerCase()}.optout@example.com`);
  core.setMailbox(ctx, id, { host: "imap.example.com", port: 993, user: name, password: "pw", secure: true, send: { host: "smtp.example.com", port: 465, secure: true } });
  const add = (i: number, status: string, over: any) => {
    const lid = nid("lst");
    db.insert(schema.listing).values({ id: lid, personId: id, brokerSlug: slugs[i % slugs.length], urlSealed: ctx.vault.seal(`https://example.com/${lid}`, "listing.url"), urlHash: lid, status, firstSeen: new Date(now - 60 * DAY).toISOString(), ...over }).run();
    return lid;
  };
  const req = (lid: string, i: number, over: any) => db.insert(schema.removalRequest).values({ id: nid("opt"), personId: id, brokerSlug: slugs[i % slugs.length], listingId: lid, method: "form", agent: "demo", result: "submitted", issuedAt: new Date(now - 40 * DAY).toISOString(), submittedAt: new Date(now - 40 * DAY).toISOString(), ...over }).run();
  for (let i = 0; i < count; i++) {
    const at = new Date(now - (i + 1) * 2 * DAY).toISOString();
    req(add(i, "removed", { statusChangedAt: at }), i, { outcome: "removed", outcomeAt: at });
  }
  const back = new Date(now - 4 * DAY).toISOString();
  const b = add(20 + n, "submitted", { statusChangedAt: back, reappearedAt: back });
  req(b, 20 + n, { submittedAt: new Date(now - 3 * DAY).toISOString() });
  for (let i = 0; i < 106; i++) {
    const at = new Date(now - (i % 26) * DAY - HOUR).toISOString();
    db.insert(schema.scan).values({ id: nid("scn"), personId: id, brokerSlug: slugs[i % slugs.length], agent: "demo", startedAt: at, finishedAt: at, result: "not_found" }).run();
  }
}
core.setUserSetting(ctx, "agent.on_host", "true");
core.setAutopilot(ctx, true);
core.finishSetup(ctx);
const zone = "America/Phoenix";
let fail = false;
let slow = 0;
const sender = { mail: async (_b: any, m: any) => { await Bun.sleep(slow); if (fail) throw Object.assign(new Error("x"), { code: "EAUTH", responseCode: 535 }); console.log("FAKE MAIL", m.to, m.subject); } };
if (core.setMonthlyChoice && scenario !== "fresh") {
  core.setMonthlyChoice(ctx, { channel: "email", email: "jane@example.com", timeZone: zone }, new Date(now - 40 * DAY));
  const prev = new Date(); prev.setUTCDate(3);
  await core.sendMonthlyMessage(ctx, prev, sender);
  if (scenario === "failed") {
    db.delete(schema.message).run();
    fail = true;
    await core.sendMonthlyMessage(ctx, prev, sender);
  }
  if (scenario === "sent") {
    const next = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 1, 17));
    await core.sendMonthlyMessage(ctx, next, sender);
  }
}
slow = 1200;
const app = createApp(ctx, { webDir: `${repo}/packages/web/dist`, monthly: sender });
Bun.serve({ port: Number(port), hostname: "127.0.0.1", fetch: async (r: Request) => {
  // The picture job's own switch: the fake sender starts working again.
  if (new URL(r.url).pathname === "/demo/mail-works") { fail = false; return new Response("ok"); }
  if (new URL(r.url).pathname === "/demo/hourly") { await core.sendMonthlyMessage(ctx, new Date(), sender); return new Response("ok"); }
  return app.fetch(r);
} });
console.log("ready", port);
