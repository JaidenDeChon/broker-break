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

function addScan(
  personId: string,
  brokerSlug: string,
  result: (typeof scan.$inferInsert)["result"],
  purpose: "sweep" | "recheck",
) {
  ctx.db
    .insert(scan)
    .values({
      id: newId("scn"),
      personId,
      brokerSlug,
      agent: "test",
      startedAt: at(-1),
      finishedAt: at(-1),
      result,
      purpose,
    })
    .run();
}

function addRequest(personId: string, brokerSlug: string, values: Partial<typeof removalRequest.$inferInsert>) {
  ctx.db
    .insert(removalRequest)
    .values({ id: newId("req"), personId, brokerSlug, method: "form", agent: "test", ...values })
    .run();
}

test("dashboard stats count the household without decrypting anything", () => {
  const p = addPerson(ctx, {
    displayName: "Jane",
    jurisdiction: "AZ",
    consent: true,
    identifiers: [{ kind: "name", value: "Jane Q Doe" }],
  });
  addListing(p.id, "alpha", "found", at(-2));
  const stuck = addListing(p.id, "alpha", "needs_human", at(-40));
  addListing(p.id, "beta", "dismissed", at(-1));
  const gone = addListing(p.id, "beta", "removed", at(-10));
  const sentA = addListing(p.id, "alpha", "submitted", at(-30));
  const sentB = addListing(p.id, "beta", "awaiting_confirmation", at(-30));
  const sentC = addListing(p.id, "beta", "submitted", at(-30));
  // Two removals, 4 and 6 days after their opt-outs went out: the median is 5.
  addRequest(p.id, "beta", { listingId: gone, submittedAt: at(-10), outcome: "removed", outcomeAt: at(-6) });
  addRequest(p.id, "alpha", { issuedAt: at(-8), outcome: "removed", outcomeAt: at(-2) });
  addRequest(p.id, "alpha", { listingId: sentA, dueBy: at(-1) });
  addRequest(p.id, "beta", { listingId: sentB, dueBy: at(3) });
  addRequest(p.id, "beta", { listingId: sentC, dueBy: at(20) });
  // The listing moved on to a person, so the scheduler will never recheck it: not counted.
  addRequest(p.id, "alpha", { listingId: stuck, dueBy: at(-5) });
  for (const [result, purpose] of [
    ["found", "sweep"],
    ["not_found", "recheck"],
  ] as const) {
    addScan(p.id, "alpha", result, purpose);
  }
  // A blocked search got no answer, so beta isn't up to date.
  addScan(p.id, "beta", "blocked", "sweep");

  const s = dashboardStats(ctx, NOW);
  expect(s).toMatchObject({
    open: 5,
    removed: 1,
    removalRate: 1 / 6,
    medianDaysToRemoval: 5,
    byStatus: { found: 1, needs_human: 1, dismissed: 1, removed: 1, submitted: 2, awaiting_confirmation: 1 },
    rechecks: { overdue: 1, thisWeek: 1, later: 1 },
    scanResults: { found: 1, blocked: 1, not_found: 1, error: 0 },
    // One searchable person, two searchable brokers, only alpha answered.
    coverage: { current: 1, possible: 2 },
  });
  expect(s.topBrokers[0]).toEqual({ slug: "alpha", name: "ALPHA", open: 3 });
  // Overdue first.
  expect(s.rechecks.next.map((r) => r.dueBy)).toEqual([at(-1), at(3), at(20)]);
  expect(s.weeks).toHaveLength(12);
  expect(s.weeks.at(-1)).toEqual({ week: "2026-12-07", found: 1, removed: 1 });
  // The dismissed listing isn't counted as found; a removal lands in the week it happened.
  expect(s.weeks.at(-2)).toEqual({ week: "2026-11-30", found: 0, removed: 1 });
  expect(s.weeks.at(-3)).toEqual({ week: "2026-11-23", found: 1, removed: 0 });
});
