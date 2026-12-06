import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recentEvents } from "../src/audit";
import { type Context, initialize, openContext } from "../src/context";
import { BUREAUS, freezeStatus, setFrozen } from "../src/freeze";
import { nextJob, reportJob, type ScanJob } from "../src/jobs";
import { addPerson } from "../src/people";
import { personReport } from "../src/report";
import { quietMonitoring, tempPaths } from "./helpers";

let paths: ReturnType<typeof tempPaths>;
let catalogDir: string;
let ctx: Context;
const asPerson = (): Context => ({ ...ctx, actor: "dashboard" });

beforeEach(async () => {
  paths = tempPaths();
  catalogDir = mkdtempSync(join(tmpdir(), "pd-brokers-"));
  writeFileSync(
    join(catalogDir, "lookupco.yaml"),
    `slug: lookupco
name: Lookup Co
domain: lookupco.com
category: people_search
tier: 1
search: { url: "https://lookupco.com/{name_slug}", by: [name] }
opt_out: { method: form, url: "https://lookupco.com/optout", needs: [listing_url] }
recheck_days: 30
sources: [{ title: test, url: "https://example.org" }]
`,
  );
  process.env.PD_BROKERS_DIR = catalogDir;
  await initialize(paths, { actor: "test" });
  ctx = await openContext(paths, "claude-code");
});
afterEach(() => {
  paths.cleanup();
  rmSync(catalogDir, { recursive: true, force: true });
  delete process.env.PD_BROKERS_DIR;
});

const jane = () => {
  const p = addPerson(ctx, {
    displayName: "Jane",
    jurisdiction: "AZ",
    consent: true,
    identifiers: [{ kind: "name", value: "Jane Q Doe" }],
  });
  quietMonitoring(ctx, p.id);
  return p;
};

describe("credit freeze checklist", () => {
  test("lists the bureaus, records what a person froze, and only people record it", () => {
    const p = jane();
    expect(freezeStatus(ctx, p.id).map((b) => b.id)).toEqual(BUREAUS.map((b) => b.id));
    expect(freezeStatus(ctx, p.id).every((b) => b.frozenAt === null)).toBe(true);
    expect(() => setFrozen(ctx, p.id, "equifax", true)).toThrow("Only a person");
    expect(() => setFrozen(asPerson(), p.id, "nope", true)).toThrow("bureau is one of");
    expect(() => setFrozen(asPerson(), "per_missing", "equifax", true)).toThrow("No person");
    const after = setFrozen(asPerson(), p.id, "equifax", true, new Date("2026-12-06T12:00:00Z"));
    expect(after.find((b) => b.id === "equifax")?.frozenAt).toBe("2026-12-06T12:00:00.000Z");
    expect(setFrozen(asPerson(), p.id, "equifax", false).find((b) => b.id === "equifax")?.frozenAt).toBeNull();
    expect(recentEvents(ctx.db).some((e) => e.action === "freeze.set")).toBe(true);
  });
});

describe("person report", () => {
  test("lists requests and listings by site and date, never a listing URL", () => {
    const p = jane();
    const s = nextJob(ctx, { kind: "scan" }).job as ScanJob;
    reportJob(ctx, s.id, {
      result: "found",
      listings: [{ url: "https://lookupco.com/jane-q-doe/123", matched: ["name", "city"], confidence: 90 }],
    });
    const o = nextJob(ctx, { kind: "optout" }).job!;
    reportJob(ctx, o.id, { result: "submitted", confirmationRef: "ABC-1" } as never);
    setFrozen(asPerson(), p.id, "experian", true);

    const r = personReport(ctx, p.id);
    expect(r.person).toMatchObject({ id: p.id, displayName: "Jane" });
    expect(r.totals).toEqual({ listings: 1, removed: 0, requests: 1 });
    expect(r.listings[0]).toMatchObject({ broker: "Lookup Co", domain: "lookupco.com", status: "submitted" });
    expect(r.requests[0]).toMatchObject({
      broker: "Lookup Co",
      method: "form",
      result: "submitted",
      confirmationRef: "ABC-1",
    });
    expect(r.freezes.find((f) => f.id === "experian")?.frozenAt).not.toBeNull();
    expect(JSON.stringify(r)).not.toContain("jane-q-doe");
    expect(recentEvents(ctx.db).some((e) => e.action === "report.view")).toBe(true);
  });
});
