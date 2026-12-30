import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { recentEvents } from "../src/audit";
import { setAutopilot } from "../src/autopilot-switch";
import { ensureOutsideSite, syncCatalogIfChanged } from "../src/catalog/sync";
import { type Company, setCompanyChoice, syncCompanies } from "../src/companies";
import { type Context, initialize, openContext } from "../src/context";
import { coverageByState, coverageFor } from "../src/coverage";
import { type ListingStatus, listing, privacyCase, removalRequest } from "../src/db/schema";
import { newId } from "../src/ids";
import { addPerson } from "../src/people";
import { shareableReport } from "../src/report";
import { leftoverLinks } from "../src/search-leftovers";
import { tempPaths } from "./helpers";

let paths: ReturnType<typeof tempPaths>;
let catalogDir: string;
let ctx: Context;
let jane: string;
const NOW = new Date("2026-12-29T12:00:00Z");

const entry = (slug: string, name: string, extra = "") => `slug: ${slug}
name: ${name}
domain: ${slug}.com
category: people_search
tier: 1
search: { url: "https://${slug}.com/{name_slug}", by: [name] }
opt_out: { method: form, url: "https://${slug}.com/optout", needs: [listing_url] }
recheck_days: 30
sources: [{ title: test, url: "https://example.org" }]
${extra}`;

beforeEach(async () => {
  paths = tempPaths();
  catalogDir = mkdtempSync(join(tmpdir(), "pd-brokers-"));
  const add = (slug: string, name: string, extra?: string) =>
    writeFileSync(join(catalogDir, `${slug}.yaml`), entry(slug, name, extra));
  add("bigco", "Big Co");
  add("brandco", "Brand Co", "parent: bigco\n");
  add("azonly", "Arizona Only", "jurisdictions: [AZ]\n");
  process.env.PD_BROKERS_DIR = catalogDir;
  await initialize(paths, { actor: "test" });
  ctx = await openContext(paths, "dashboard");
  syncCatalogIfChanged(ctx);
  jane = addPerson(ctx, { displayName: "Jane Q Doe", jurisdiction: "AZ", consent: true }).id;
});
afterEach(() => {
  paths.cleanup();
  rmSync(catalogDir, { recursive: true, force: true });
  delete process.env.PD_BROKERS_DIR;
});

function addListing(brokerSlug: string, status: ListingStatus, statusChangedAt: string) {
  const id = newId("lst");
  const url = `https://${brokerSlug}.com/jane-q-doe/${id}`;
  ctx.db
    .insert(listing)
    .values({
      id,
      personId: jane,
      brokerSlug,
      urlSealed: ctx.vault.seal(url, "listing.url"),
      urlHash: id,
      status,
      firstSeen: "2026-11-02T10:00:00.000Z",
      statusChangedAt,
    })
    .run();
  return { id, url };
}

describe("coverage", () => {
  test("counts a state's sites, and the companies behind them once", () => {
    expect(coverageFor(ctx, "arizona")).toEqual({
      state: "AZ",
      name: "Arizona",
      brokers: { count: 3, names: ["Arizona Only", "Big Co", "Brand Co"] },
      companies: { count: 2, names: ["Arizona Only", "Big Co"] },
      letters: expect.any(Number),
      national: 2,
      stateSpecific: 1,
    });
    expect(coverageFor(ctx, "TX").brokers.count).toBe(2);
    expect(coverageByState(ctx).find((s) => s.state === "TX")).toEqual({
      state: "TX",
      name: "Texas",
      brokers: 2,
      companies: 1,
      letters: expect.any(Number),
    });
    expect(() => coverageFor(ctx, "Narnia")).toThrow("not a US state");
  });

  test("counts the companies that get a letter there: not one for other states only, or one left out", () => {
    setAutopilot(ctx, true, NOW);
    const company = (n: number, over: Partial<Company> = {}): Company => ({
      ids: [`ca-${n}`],
      name: `Data ${n}`,
      kind: "marketing",
      domains: [`data${n}-co.com`],
      email: `privacy@data${n}-co.com`,
      ...over,
    });
    syncCompanies(ctx, [
      company(1),
      company(2, { states: ["AZ"] }),
      company(3),
      company(4, { email: undefined }), // gives no way to ask
    ]);
    setCompanyChoice(ctx, { skip: ["co-ca-3"] });
    expect(coverageFor(ctx, "AZ").letters).toBe(2);
    expect(coverageFor(ctx, "CA").letters).toBe(1);
    expect(coverageByState(ctx).find((s) => s.state === "AZ")!.letters).toBe(2);
  });
});

describe("removed listings search engines may still show", () => {
  test("gives each recent one's address to a person, and logs the look without it", () => {
    const recent = addListing("bigco", "removed", "2026-12-20T00:00:00.000Z");
    addListing("bigco", "submitted", "2026-12-20T00:00:00.000Z");
    addListing("brandco", "removed", "2026-06-01T00:00:00.000Z");
    const out = leftoverLinks(ctx, jane, NOW);
    expect(out.pages).toEqual([
      { listingId: recent.id, broker: "Big Co", removedAt: "2026-12-20T00:00:00.000Z", url: recent.url },
    ]);
    expect(out.forms.map((f) => f.engine)).toEqual(["google", "bing"]);
    const [logged] = recentEvents(ctx.db, 1);
    expect(logged).toMatchObject({ action: "listing.reveal", details: { count: 1, personId: jane } });
    expect(JSON.stringify(logged)).not.toContain("jane-q-doe");
    expect(() => leftoverLinks({ ...ctx, actor: "claude-code" }, jane, NOW)).toThrow("Only a person");
  });
});

describe("the report to share", () => {
  test("has companies, dates and counts, and nothing about the person", () => {
    const removed = addListing("bigco", "removed", "2026-12-20T00:00:00.000Z");
    addListing("bigco", "found", "2026-12-20T00:00:00.000Z");
    addListing("brandco", "dismissed", "2026-12-20T00:00:00.000Z");
    const outside = ctx.db.transaction((tx) => ensureOutsideSite(tx, "janeqdoe.example"));
    ctx.db
      .update(listing)
      .set({ brokerSlug: outside })
      .where(eq(listing.id, addListing("brandco", "needs_human", "2026-12-20T00:00:00.000Z").id))
      .run();
    ctx.db
      .insert(removalRequest)
      .values({
        id: newId("opt"),
        personId: jane,
        listingId: removed.id,
        brokerSlug: "bigco",
        method: "form",
        issuedAt: "2026-11-03T10:00:00.000Z",
        submittedAt: "2026-11-03T10:05:00.000Z",
        result: "submitted",
        confirmationRef: "REF-123",
        agent: "test",
      } as never)
      .run();

    ctx.db
      .insert(privacyCase)
      .values({
        id: newId("cas"),
        personId: jane,
        brokerSlug: "bigco",
        ref: "BB-SECRET01",
        state: "closed",
        outcome: "deleted",
        openedAt: "2026-11-03T10:00:00.000Z",
      })
      .run();

    const { report, text } = shareableReport(ctx, jane, NOW);
    expect(report).toEqual({
      generatedOn: "2026-12-29",
      totals: { companies: 1, listings: 3, removed: 1, requestsSent: 1 },
      companies: [
        {
          company: "Big Co",
          listings: 2,
          outcomes: { removed: 1, found: 1 },
          letter: "says it deleted the data",
          firstFound: "2026-11-02",
          requestsSent: ["2026-11-03"],
          lastRemoved: "2026-12-20",
        },
      ],
      otherSites: { listings: 1 },
    });
    expect(text).toContain("3 listings found, 1 removed. 1 request sent. 1 company in all.");
    expect(text).toContain("Big Co: 1 listing removed; 1 listing found; first found 2026-11-02; 1 request sent");
    for (const secret of [jane, "Jane", "janeqdoe", "REF-123", "BB-SECRET01", removed.id, "AZ", "Arizona"]) {
      expect(JSON.stringify(report) + text).not.toContain(secret);
    }
    expect(recentEvents(ctx.db, 1)[0]!.action).toBe("report.share");
  });
});
