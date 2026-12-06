import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { syncCatalog } from "../src/catalog/sync";
import { type Context, initialize, openContext } from "../src/context";
import { broker as brokerTable } from "../src/db/schema";
import {
  countDue,
  type DiscoverJob,
  MAX_WEB_HITS,
  nextJob,
  queueHumanSteps,
  type reportDiscover,
  reportJob,
  type reportWatch,
  type WatchJob,
} from "../src/jobs";
import { listListings } from "../src/listings";
import { addPerson } from "../src/people";
import { listUserSettings, setUserSetting, tokenUsage } from "../src/settings-keys";
import { completeTask, listTasks } from "../src/tasks";
import { tempPaths } from "./helpers";

const yaml = (slug: string, opts: { search?: boolean; covers?: string[] } = {}) => `
slug: ${slug}
name: ${slug}
domain: ${slug}.com
category: people_search
tier: 1
${opts.covers ? `covers: [${opts.covers.join(", ")}]` : ""}
${opts.search === false ? "" : `search:\n  url: https://${slug}.com/name/{name_slug}\n  by: [name]`}
opt_out:
  method: form
  url: https://${slug}.com/optout
recheck_days: 30
sources:
  - title: test
    url: https://example.org
`;

let paths: ReturnType<typeof tempPaths>;
let catalogDir: string;
let ctx: Context;
const asPerson = (): Context => ({ ...ctx, actor: "cli" });
const day = (n: number) => new Date(Date.UTC(2026, 11, 6 + n, 12));

beforeEach(async () => {
  paths = tempPaths();
  catalogDir = mkdtempSync(join(tmpdir(), "pd-brokers-"));
  writeFileSync(join(catalogDir, "lookupco.yaml"), yaml("lookupco", { covers: ["brandco.com"] }));
  writeFileSync(join(catalogDir, "mktco.yaml"), yaml("mktco", { search: false }));
  process.env.PD_BROKERS_DIR = catalogDir;
  await initialize(paths, { actor: "test" });
  ctx = await openContext(paths, "claude-code");
});

afterEach(() => {
  paths.cleanup();
  rmSync(catalogDir, { recursive: true, force: true });
  delete process.env.PD_BROKERS_DIR;
});

const jane = () =>
  addPerson(ctx, {
    displayName: "Jane",
    jurisdiction: "AZ",
    consent: true,
    identifiers: [
      { kind: "name", value: "Jane Q Doe" },
      { kind: "alias", value: "Janie Doe" },
      { kind: "city", value: "Tempe, AZ" },
      { kind: "city", value: "Mesa, AZ", current: false },
      { kind: "dob", value: "1990-06-15" },
      { kind: "relative", value: "John Doe" },
    ],
  });

const discoverOf = (when: Date) => nextJob(ctx, { kind: "discover" }, when).job as DiscoverJob | null;
const watchOf = (when: Date) => nextJob(ctx, { kind: "watch" }, when).job as WatchJob | null;
const report = (id: string, r: unknown, when: Date) =>
  reportJob(ctx, id, r as never, when) as ReturnType<typeof reportDiscover> & ReturnType<typeof reportWatch>;
const hit = (url: string, confidence = 90) => ({ url, matched: ["name", "city"], confidence });
const statusOf = (id: string) => listListings(ctx).find((l) => l.id === id)?.status;

describe("Results about you", () => {
  test("each active person gets the setup step once", () => {
    const p = jane();
    queueHumanSteps(ctx, day(0));
    queueHumanSteps(ctx, day(1));
    nextJob(ctx, {}, day(1));
    const tasks = listTasks(ctx, { all: true }).filter((t) => t.kind === "setup");
    expect(tasks).toHaveLength(1);
    expect(tasks[0]!.personId).toBe(p.id);
    expect(tasks[0]!.notes).toContain("https://myactivity.google.com/results-about-you");
    expect(tasks[0]!.notes).not.toContain("Jane");
    completeTask(asPerson(), tasks[0]!.id, { decision: "done" }, day(1));
    queueHumanSteps(ctx, day(2));
    expect(listTasks(ctx).filter((t) => t.kind === "setup")).toHaveLength(0);
  });
});

describe("web search", () => {
  test("hands out search terms and match hints, leases the job, and waits the interval", () => {
    const p = jane();
    const job = discoverOf(day(0))!;
    expect(job).toMatchObject({ kind: "discover", personId: p.id, maxHits: MAX_WEB_HITS });
    expect(job.search.queries).toEqual(['"Jane Q Doe" "Tempe, AZ"', '"Janie Doe" "Tempe, AZ"']);
    expect(job.match).toEqual({ age: 36, pastCities: ["Mesa, AZ"], relatives: ["John Doe"] });
    expect(discoverOf(day(0))).toBeNull(); // leased
    report(job.id, { result: "not_found" }, day(0));
    expect(discoverOf(day(29))).toBeNull();
    expect(discoverOf(day(31))).not.toBeNull();
  });

  test("a blocked search is retried after a day", () => {
    jane();
    report(discoverOf(day(0))!.id, { result: "blocked" }, day(0));
    expect(discoverOf(day(0))).toBeNull();
    expect(discoverOf(day(2))).not.toBeNull();
  });

  test("catalog pages become listings; other sites go to the person; broker-wide sites are skipped", () => {
    const p = jane();
    const job = discoverOf(day(0))!;
    const r = report(
      job.id,
      {
        result: "found",
        listings: [
          hit("https://www.lookupco.com/people/jane-q-doe/1"),
          hit("https://www.otherlookup.net/p/jane-doe", 60),
          hit("https://mktco.com/profile/1"),
        ],
      },
      day(0),
    );
    expect(r.ignored).toEqual(["mktco"]);
    expect(r.listings.map((l) => [l.offCatalog, l.status])).toEqual([
      [false, "found"],
      [true, "needs_human"],
    ]);
    const tasks = listTasks(ctx);
    const off = tasks.find((t) => t.kind === "off_catalog")!;
    expect(off.brokerSlug).toBe("site-otherlookup-net");
    expect(off.notes).toContain("otherlookup.net isn't in the catalog");
    expect(off.notes).not.toContain("jane");
    const row = ctx.db.select().from(brokerTable).where(eq(brokerTable.slug, "site-otherlookup-net")).get()!;
    expect(row).toMatchObject({ inCatalog: false, domain: "otherlookup.net" });

    // Nothing scans or files opt-outs on a site outside the catalog.
    expect(nextJob(ctx, { kind: "scan", personId: p.id }, day(0)).job?.kind).toBe("scan");
    for (let i = 0; i < 3; i++) {
      const o = nextJob(ctx, { kind: "optout" }, day(0)).job;
      if (!o) break;
      expect((o as { broker: { slug: string } }).broker.slug).not.toBe("site-otherlookup-net");
      reportJob(ctx, o.id, { result: "submitted" } as never, day(0));
    }

    // A catalog sync keeps the placeholder, because a listing points at it.
    syncCatalog(ctx, catalogDir);
    expect(ctx.db.select().from(brokerTable).where(eq(brokerTable.slug, "site-otherlookup-net")).get()).toBeDefined();
  });

  test("off-catalog answers: done counts as removed until it's seen again; not_me dismisses", () => {
    jane();
    const first = report(
      discoverOf(day(0))!.id,
      {
        result: "found",
        listings: [hit("https://otherlookup.net/p/1"), hit("https://thirdsite.org/p/1")],
      },
      day(0),
    );
    const [a, b] = first.listings;
    const taskFor = (listingId: string) => listTasks(ctx).find((t) => t.listingId === listingId)!;
    expect(() => completeTask(asPerson(), taskFor(a!.id).id)).toThrow("needs --decision");
    completeTask(asPerson(), taskFor(a!.id).id, { decision: "done" }, day(1));
    completeTask(asPerson(), taskFor(b!.id).id, { decision: "not_me" }, day(1));
    expect(statusOf(a!.id)).toBe("removed");
    expect(statusOf(b!.id)).toBe("dismissed");

    const again = report(
      discoverOf(day(31))!.id,
      { result: "found", listings: [hit("https://otherlookup.net/p/1")] },
      day(31),
    );
    expect(again.listings[0]).toMatchObject({ id: a!.id, status: "needs_human", isNew: false, offCatalog: true });
    expect(taskFor(a!.id).notes).toContain("is back");
  });

  test("a page seen before stays with its broker, even after the catalog adds the site", () => {
    jane();
    const first = report(
      discoverOf(day(0))!.id,
      { result: "found", listings: [hit("https://newsite.com/p/1")] },
      day(0),
    );
    writeFileSync(join(catalogDir, "newsite.yaml"), yaml("newsite"));
    syncCatalog(ctx, catalogDir);
    const again = report(
      discoverOf(day(31))!.id,
      { result: "found", listings: [hit("https://newsite.com/p/1")] },
      day(31),
    );
    expect(again.listings[0]).toMatchObject({ id: first.listings[0]!.id, offCatalog: true });
  });

  test("rejects bad reports", () => {
    jane();
    const job = discoverOf(day(0))!;
    expect(() => report(job.id, { result: "found", listings: [] }, day(0))).toThrow("at least one");
    expect(() => report(job.id, { result: "not_found", listings: [hit("https://x.com/1")] }, day(0))).toThrow("Only a");
    const many = Array.from({ length: MAX_WEB_HITS + 1 }, (_, i) => hit(`https://x.com/${i}`));
    expect(() => report(job.id, { result: "found", listings: many }, day(0))).toThrow("at most");
    expect(() =>
      report(job.id, { result: "found", listings: [{ ...hit("https://x.com/1"), matched: ["Jane"] }] }, day(0)),
    ).toThrow("signal kinds only");
    expect(() => report("dsc_nope", { result: "not_found" }, day(0))).toThrow("No job");
  });

  test("an expired job that was handed out again can't be reported", () => {
    jane();
    const a = discoverOf(day(0))!;
    const b = discoverOf(day(1))!;
    expect(() => report(a.id, { result: "not_found" }, day(1))).toThrow(`handed out again as ${b.id}`);
  });
});

describe("new-broker watch", () => {
  test("one watch for the household, listing what the catalog covers", () => {
    jane();
    expect(nextJob(ctx, { kind: "watch", personId: "per_x" }, day(0)).job).toBeNull();
    const job = watchOf(day(0))!;
    expect(job.known).toEqual(["brandco.com", "lookupco.com", "mktco.com"]);
    expect(job.sources[0]).toContain("Big-Ass-Data-Broker-Opt-Out-List");
    expect(watchOf(day(0))).toBeNull();
  });

  test("tells the household about each new broker once", () => {
    jane();
    const r = report(
      watchOf(day(0))!.id,
      {
        result: "found",
        brokers: [
          { name: "Fresh Lookup", domain: "www.FreshLookup.com" },
          { name: "Fresh Lookup again", domain: "freshlookup.com" },
          { name: "Known", domain: "people.lookupco.com" },
          { name: "Brand", domain: "brandco.com" },
        ],
      },
      day(0),
    );
    expect(r.newBrokers).toEqual([{ name: "Fresh Lookup", domain: "freshlookup.com" }]);
    expect(r.alreadyKnown).toBe(3);
    const notice = listTasks(ctx).find((t) => t.id === r.task)!;
    expect(notice).toMatchObject({ kind: "notice", personId: null });
    expect(notice.notes).toContain("Fresh Lookup (freshlookup.com)");

    const later = watchOf(day(31))!;
    expect(later.known).toContain("freshlookup.com");
    const r2 = report(later.id, { result: "found", brokers: [{ name: "Fresh", domain: "freshlookup.com" }] }, day(31));
    expect(r2.newBrokers).toEqual([]);
    expect(r2.task).toBeUndefined();
  });

  test("rejects bad brokers", () => {
    jane();
    const job = watchOf(day(0))!;
    expect(() =>
      report(job.id, { result: "found", brokers: [{ name: "X", domain: "https://x.com/a" }] }, day(0)),
    ).toThrow("bare domain");
    expect(() => report(job.id, { result: "found", brokers: [{ name: " ", domain: "x.com" }] }, day(0))).toThrow(
      "needs a name",
    );
  });
});

describe("settings and due counts", () => {
  test("the watch is household-only; web search can be set per person", () => {
    const p = jane();
    expect(() => setUserSetting(ctx, "frequency.new_broker_watch_days", "7", p.id)).toThrow("whole household");
    setUserSetting(ctx, "frequency.web_search_days", "7", p.id);
    const keys = listUserSettings(ctx, p.id).map((s) => s.key);
    expect(keys).toContain("frequency.web_search_days");
    expect(keys).not.toContain("frequency.new_broker_watch_days");
    expect(listUserSettings(ctx).find((s) => s.key === "frequency.new_broker_watch_days")?.scope).toBe("household");
    expect(tokenUsage("frequency.web_search_days", 30, 30)).toBe("low");
    expect(tokenUsage("frequency.web_search_days", 1, 30)).toBe("high");
  });

  test("web searches and the watch count as due work", () => {
    writeFileSync(join(catalogDir, "lookupco.yaml"), yaml("lookupco", { search: false }));
    rmSync(join(catalogDir, "mktco.yaml"));
    jane();
    syncCatalog(ctx, catalogDir);
    // lookupco is broker-wide now: one opt-out, plus the web search and the watch.
    expect(countDue(ctx, day(0))).toBe(3);
  });
});
