import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncCatalogIfChanged } from "../src/catalog/sync";
import { type Context, initialize, openContext } from "../src/context";
import { type ListingStatus, listing, removalRequest, scan } from "../src/db/schema";
import { newId } from "../src/ids";
import { addPerson } from "../src/people";
import { dashboardStats } from "../src/stats";
import { tempPaths } from "./helpers";

let paths: ReturnType<typeof tempPaths>;
let catalogDir: string;
let ctx: Context;

const NOW = new Date("2026-12-09T12:00:00.000Z"); // a Wednesday
const at = (days: number) => new Date(NOW.getTime() + days * 86_400_000).toISOString();

beforeEach(async () => {
  paths = tempPaths();
  catalogDir = mkdtempSync(join(tmpdir(), "pd-brokers-"));
  process.env.PD_BROKERS_DIR = catalogDir;
  for (const slug of ["alpha", "beta"]) {
    writeFileSync(
      join(catalogDir, `${slug}.yaml`),
      `slug: ${slug}\nname: ${slug.toUpperCase()}\ndomain: ${slug}.com\ncategory: people_search\ntier: 1\n` +
        `search: { url: "https://${slug}.com/s/{name_slug}", by: [name] }\n` +
        `opt_out: { method: form, url: "https://${slug}.com/optout", needs: [listing_url] }\n` +
        `recheck_days: 30\nsources: [{ title: test, url: "https://example.org" }]\n`,
    );
  }
  await initialize(paths, { actor: "test" });
  ctx = await openContext(paths, "test");
  syncCatalogIfChanged(ctx);
});

afterEach(() => {
  paths.cleanup();
  rmSync(catalogDir, { recursive: true, force: true });
  delete process.env.PD_BROKERS_DIR;
});

function addListing(personId: string, brokerSlug: string, status: ListingStatus, firstSeen: string) {
  const id = newId("lst");
  ctx.db
    .insert(listing)
    .values({ id, personId, brokerSlug, status, firstSeen, urlSealed: "sealed", urlHash: id })
    .run();
  return id;
}

function addRequest(personId: string, brokerSlug: string, values: Partial<typeof removalRequest.$inferInsert>) {
  ctx.db
    .insert(removalRequest)
    .values({ id: newId("req"), personId, brokerSlug, method: "form", agent: "test", ...values })
    .run();
}

test("dashboard stats count the household without decrypting anything", () => {
  const p = addPerson(ctx, { displayName: "Jane", jurisdiction: "AZ", consent: true });
  addListing(p.id, "alpha", "found", at(-2));
  addListing(p.id, "alpha", "needs_human", at(-40));
  addListing(p.id, "beta", "dismissed", at(-1));
  const gone = addListing(p.id, "beta", "removed", at(-10));
  addRequest(p.id, "beta", { listingId: gone, outcome: "removed", outcomeAt: at(-6) });
  addRequest(p.id, "alpha", { dueBy: at(-1) });
  addRequest(p.id, "alpha", { dueBy: at(3) });
  addRequest(p.id, "beta", { dueBy: at(20) });
  for (const [result, purpose] of [
    ["found", "sweep"],
    ["blocked", "sweep"],
    ["not_found", "recheck"],
  ] as const) {
    ctx.db
      .insert(scan)
      .values({
        id: newId("scn"),
        personId: p.id,
        brokerSlug: "alpha",
        agent: "test",
        startedAt: at(-1),
        result,
        purpose,
      })
      .run();
  }

  const s = dashboardStats(ctx, NOW);
  expect(s).toMatchObject({
    open: 2,
    removed: 1,
    removalRate: 1 / 3,
    medianDaysToRemoval: 4,
    byStatus: { found: 1, needs_human: 1, dismissed: 1, removed: 1 },
    topBrokers: [{ slug: "alpha", name: "ALPHA", open: 2 }],
    rechecks: { overdue: 1, thisWeek: 1, later: 1 },
    scanResults: { found: 1, blocked: 1, not_found: 1, error: 0 },
    // One person, two catalog brokers, only alpha swept.
    coverage: { searched: 1, possible: 2 },
  });
  expect(s.rechecks.next.map((r) => r.broker)).toEqual(["ALPHA", "BETA"]);
  expect(s.weeks).toHaveLength(12);
  expect(s.weeks.at(-1)).toEqual({ week: "2026-12-07", found: 1, removed: 0 });
  // The dismissed listing isn't counted as found; a removal lands in the week it happened.
  expect(s.weeks.at(-2)).toEqual({ week: "2026-11-30", found: 0, removed: 1 });
  expect(s.weeks.at(-3)).toEqual({ week: "2026-11-23", found: 1, removed: 0 });
});
