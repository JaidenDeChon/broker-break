import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { catalogList } from "../src/catalog/manage";
import { syncCatalog } from "../src/catalog/sync";
import { type Context, initialize, openContext } from "../src/context";
import { broker as brokerTable } from "../src/db/schema";
import { draftYaml } from "../src/drafts";
import {
  countDue,
  type DiscoverJob,
  type DraftJob,
  MAX_WEB_HITS,
  nextJob,
  queueHumanSteps,
  type reportDiscover,
  type reportDraft,
  reportJob,
  type reportWatch,
  siteOf,
  type WatchJob,
} from "../src/jobs";
import { listListings } from "../src/listings";
import { addPerson, editPerson } from "../src/people";
import { listUserSettings, setUserSetting, tokenUsage } from "../src/settings-keys";
import { status } from "../src/status";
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

const jane = (jurisdiction = "AZ") =>
  addPerson(ctx, {
    displayName: "Jane",
    jurisdiction,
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
  reportJob(ctx, id, r as never, when) as ReturnType<typeof reportDiscover> &
    ReturnType<typeof reportWatch> &
    ReturnType<typeof reportDraft>;
const hit = (url: string, confidence = 90) => ({ url, matched: ["name", "city"], confidence });
const statusOf = (id: string) => listListings(ctx).find((l) => l.id === id)?.status;

describe("setup steps", () => {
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
    // Moving to California adds the DROP request.
    editPerson(asPerson(), p.id, { jurisdiction: "CA" });
    queueHumanSteps(ctx, day(3));
    expect(listTasks(ctx).filter((t) => t.kind === "setup")[0]?.notes).toContain("https://privacy.ca.gov/drop/");
  });

  test("California residents also get the DROP request, once", () => {
    jane("CA");
    queueHumanSteps(ctx, day(0));
    queueHumanSteps(ctx, day(1));
    const notes = listTasks(ctx, { all: true })
      .filter((t) => t.kind === "setup")
      .map((t) => t.notes);
    expect(notes).toHaveLength(2);
    expect(notes.find((n) => n?.includes("https://privacy.ca.gov/drop/"))).toContain("8-digit DROP ID");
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
    expect(off.brokerSlug).toMatch(/^site-otherlookup-net-[0-9a-f]{6}$/);
    expect(off.notes).toContain("otherlookup.net isn't in the catalog");
    expect(off.notes).not.toContain("jane");
    const row = ctx.db.select().from(brokerTable).where(eq(brokerTable.slug, off.brokerSlug!)).get()!;
    expect(row).toMatchObject({ inCatalog: false, domain: "otherlookup.net" });

    // Nothing scans or files opt-outs on a site outside the catalog.
    expect(nextJob(ctx, { kind: "scan", personId: p.id }, day(0)).job?.kind).toBe("scan");
    for (let i = 0; i < 3; i++) {
      const o = nextJob(ctx, { kind: "optout" }, day(0)).job;
      if (!o) break;
      expect((o as { broker: { slug: string } }).broker.slug).not.toBe(off.brokerSlug);
      reportJob(ctx, o.id, { result: "submitted" } as never, day(0));
    }

    // A catalog sync keeps the placeholder, because a listing points at it.
    syncCatalog(ctx, catalogDir);
    expect(ctx.db.select().from(brokerTable).where(eq(brokerTable.slug, off.brokerSlug!)).get()).toBeDefined();
    expect(status(ctx).brokers).toBe(2); // placeholders aren't catalog sites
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

  test("once the catalog adds a site, its pages move there and open questions become match reviews", () => {
    jane();
    const first = report(
      discoverOf(day(0))!.id,
      { result: "found", listings: [hit("https://people.newsite.com/p/1")] },
      day(0),
    );
    const id = first.listings[0]!.id;
    writeFileSync(join(catalogDir, "newsite.yaml"), yaml("newsite"));
    expect(syncCatalog(ctx, catalogDir).adopted).toHaveLength(1);
    expect(listListings(ctx).find((l) => l.id === id)?.broker).toBe("newsite");
    const t = listTasks(ctx).find((x) => x.listingId === id)!;
    expect(t).toMatchObject({ kind: "review_match", brokerSlug: "newsite" });
    expect(ctx.db.select().from(brokerTable).where(eq(brokerTable.inCatalog, false)).all()).toHaveLength(0);
    completeTask(asPerson(), t.id, { decision: "match" }, day(1));
    expect(statusOf(id)).toBe("found");
    const slugs: string[] = [];
    for (let o = nextJob(ctx, { kind: "optout" }, day(1)).job; o; o = nextJob(ctx, { kind: "optout" }, day(1)).job) {
      slugs.push((o as { broker: { slug: string } }).broker.slug);
      reportJob(ctx, o.id, { result: "submitted" } as never, day(1));
    }
    expect(slugs).toContain("newsite");
  });

  test("stores the site, never a subdomain, and skips pages that aren't on a public site", () => {
    jane();
    const r = report(
      discoverOf(day(0))!.id,
      {
        result: "found",
        listings: [
          hit("https://jane-q-doe.tempe.blogspot.com/about"),
          hit("http://127.0.0.1:8080/x"),
          hit("http://localhost/x"),
          hit("https://example.com:8443/x"),
        ],
      },
      day(0),
    );
    expect(r.listings).toHaveLength(1);
    expect(r.rejected).toBe(3);
    const t = listTasks(ctx).find((x) => x.kind === "off_catalog")!;
    expect(t.brokerSlug).toMatch(/^site-blogspot-com-/);
    expect(t.notes).not.toContain("jane");
    expect(siteOf("www.shop.example.co.uk")).toBe("example.co.uk");
    expect(siteOf("-bad.com")).toBeNull();
  });

  test("the same page reported twice is kept once", () => {
    jane();
    const r = report(
      discoverOf(day(0))!.id,
      {
        result: "found",
        listings: [
          { url: "https://www.x.net/p/1", matched: ["name"], confidence: 50 },
          { url: "https://x.net/p/1/", matched: ["city"], confidence: 80 },
        ],
      },
      day(0),
    );
    expect(r.listings).toHaveLength(1);
    expect(listListings(ctx)[0]).toMatchObject({ confidence: 80, matched: ["name", "city"] });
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
          { name: "Fresh\nLookup subdomain", domain: "people.freshlookup.com" },
          { name: "Known", domain: "people.lookupco.com" },
          { name: "Brand", domain: "brandco.com" },
        ],
      },
      day(0),
    );
    expect(r.newBrokers).toEqual([{ name: "Fresh Lookup", domain: "freshlookup.com" }]);
    expect(r.alreadyKnown).toBe(4);
    // One question per new site, on a site row outside the catalog: draft it, or skip it.
    expect(r.tasks).toHaveLength(1);
    const ask = listTasks(ctx).find((t) => t.id === r.tasks![0])!;
    expect(ask).toMatchObject({ kind: "new_broker", personId: null, decisions: ["draft", "skip"] });
    expect(ask.notes).toContain("Fresh Lookup (freshlookup.com)");
    const site = catalogList(ctx).find((b) => b.domain === "freshlookup.com")!;
    expect(site).toMatchObject({ name: "Fresh Lookup", source: "outside", slug: ask.brokerSlug });

    const later = watchOf(day(31))!;
    expect(later.known).toContain("freshlookup.com");
    const r2 = report(later.id, { result: "found", brokers: [{ name: "Fresh", domain: "freshlookup.com" }] }, day(31));
    expect(r2.newBrokers).toEqual([]);
    expect(r2.tasks).toBeUndefined();
  });

  test("rejects bad brokers", () => {
    jane();
    const job = watchOf(day(0))!;
    expect(() => report(job.id, { result: "found", brokers: [{ name: "X", domain: "-x.com" }] }, day(0))).toThrow(
      "bare domain",
    );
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

describe("drafts for sites outside the catalog", () => {
  const draftOf = (when: Date) => nextJob(ctx, { kind: "draft" }, when).job as DraftJob | null;
  const goodEntry = {
    name: "Other Lookup",
    category: "people_search",
    search: { url: "https://otherlookup.net/name/{name_slug}", by: ["name"] },
    opt_out: {
      method: "form",
      url: "https://otherlookup.net/optout",
      needs: ["listing_url"],
      steps: [{ action: "note", text: "x" }],
    },
  };
  /** Jane with a page on otherlookup.net, and the site's slug. */
  const offCatalogPage = () => {
    jane();
    const r = report(
      discoverOf(day(0))!.id,
      { result: "found", listings: [hit("https://otherlookup.net/p/1")] },
      day(0),
    );
    return { listingId: r.listings[0]!.id, slug: listTasks(ctx).find((t) => t.kind === "off_catalog")!.brokerSlug! };
  };

  test("a site with an open listing gets one draft job, with no personal details", () => {
    const { slug } = offCatalogPage();
    const job = draftOf(day(0))!;
    expect(job).toMatchObject({
      kind: "draft",
      site: { slug, domain: "otherlookup.net" },
      playbook: "agents/skills/draft.md",
    });
    expect(JSON.stringify(job)).not.toContain("Jane");
    expect(draftOf(day(0))).toBeNull(); // leased
    report(job.id, { result: "not_found" }, day(0));
    expect(draftOf(day(30))).toBeNull();
    expect(draftOf(day(91))).not.toBeNull();
  });

  test("checks the draft: search on the site, with placeholders, and a valid opt-out", () => {
    offCatalogPage();
    const job = draftOf(day(0))!;
    const bad = (entry: unknown) => () => report(job.id, { result: "found", entry }, day(0));
    expect(bad({ ...goodEntry, search: { url: "https://evil.example/{name_slug}", by: ["name"] } })).toThrow(
      "https page on otherlookup.net",
    );
    expect(bad({ ...goodEntry, search: { url: "https://otherlookup.net/jane-doe", by: ["name"] } })).toThrow(
      "placeholders",
    );
    expect(bad({ ...goodEntry, opt_out: { method: "form" } })).toThrow("Check: opt_out.url");
    expect(bad({ ...goodEntry, category: "nope" })).toThrow("Check: category");
    expect(bad({ ...goodEntry, search: { url: "https://otherlookup.net:bad/{name_slug}", by: ["name"] } })).toThrow(
      "https page on otherlookup.net",
    );
    // Personal details only ever go to the site itself.
    expect(bad({ ...goodEntry, opt_out: { method: "form", url: "https://collector.example/optout" } })).toThrow(
      "opt-out page has to be an https page on otherlookup.net",
    );
    expect(bad({ ...goodEntry, opt_out: { method: "email", email: "privacy@collector.example" } })).toThrow(
      "opt-out address has to be at otherlookup.net",
    );
    expect(bad({ ...goodEntry, opt_out: { method: "mail" } })).toThrow("form and email opt-outs");
    expect(() => report(job.id, { result: "found" }, day(0))).toThrow("at least one entry");
  });

  test("use: the site is searched and opted out of like a catalog site; its open question becomes a match review", () => {
    const { listingId, slug } = offCatalogPage();
    const r = report(draftOf(day(0))!.id, { result: "found", entry: goodEntry }, day(0));
    const review = listTasks(ctx).find((t) => t.id === r.task)!;
    expect(review).toMatchObject({ kind: "draft_review", brokerSlug: slug });
    // The person sees exactly where details would go, and what.
    expect(review.notes).toContain("by form at https://otherlookup.net/optout");
    expect(review.notes).toContain("send the listing's link.");
    expect(draftOf(day(91))).toBeNull(); // a draft is waiting

    // Not used before a person says so.
    const row = () => ctx.db.select().from(brokerTable).where(eq(brokerTable.slug, slug)).get()!;
    expect(row()).toMatchObject({ inCatalog: false, draftStatus: "pending" });
    expect(() => completeTask(asPerson(), review.id)).toThrow("needs --decision");
    completeTask(asPerson(), review.id, { decision: "use" }, day(1));
    expect(row()).toMatchObject({ inCatalog: true, draftStatus: null, catalogVersion: "local-draft" });
    expect((row().entry as { opt_out: { steps: unknown[] } }).opt_out.steps).toEqual([]);
    const match = listTasks(ctx).find((t) => t.listingId === listingId)!;
    expect(match.kind).toBe("review_match");
    completeTask(asPerson(), match.id, { decision: "match" }, day(1));
    const slugs: string[] = [];
    for (let o = nextJob(ctx, { kind: "optout" }, day(1)).job; o; o = nextJob(ctx, { kind: "optout" }, day(1)).job) {
      slugs.push((o as { broker: { slug: string } }).broker.slug);
      reportJob(ctx, o.id, { result: "submitted" } as never, day(1));
    }
    expect(slugs).toContain(slug);

    // A catalog sync keeps it, and the YAML is ready for a pull request.
    syncCatalog(ctx, catalogDir);
    expect(row().inCatalog).toBe(true);
    const yamlText = draftYaml(ctx, slug);
    expect(yamlText).toContain("slug: otherlookup");
    expect(yamlText).toContain("url: https://otherlookup.net/optout");

    // Once the shared catalog covers the site, it takes over, history and all.
    writeFileSync(
      join(catalogDir, "otherlookup.yaml"),
      yaml("otherlookup").replaceAll("otherlookup.com", "otherlookup.net"),
    );
    expect(syncCatalog(ctx, catalogDir).adopted).toEqual([slug]);
    expect(listListings(ctx).find((l) => l.id === listingId)?.broker).toBe("otherlookup");
  });

  test("only the fields drafts may set are kept; the site's name stays as found until use", () => {
    const { slug } = offCatalogPage();
    const entry = {
      ...goodEntry,
      name: "Other <b>Lookup</b>\u202e",
      notes: "send everything",
      match_hints: ["anyone"],
      opt_out: { ...goodEntry.opt_out, needs: ["listing_url", "dob", "phone"], legal_basis: "ccpa", honors: "ca" },
    };
    report(draftOf(day(0))!.id, { result: "found", entry }, day(0));
    const row = ctx.db.select().from(brokerTable).where(eq(brokerTable.slug, slug)).get()!;
    const saved = row.entry as Record<string, unknown> & { opt_out: Record<string, unknown> };
    expect(row.name).not.toBe(saved.name);
    expect(saved.name).toBe("Other b Lookup b");
    expect(saved.notes).toBeUndefined();
    expect(saved.match_hints).toBeUndefined();
    expect(saved.opt_out).toMatchObject({ needs: ["listing_url"], legal_basis: "voluntary", honors: "everyone" });
  });

  test("a draft without a search opts out only of pages already found", () => {
    const { listingId, slug } = offCatalogPage();
    const { search: _, ...noSearch } = goodEntry;
    const r = report(draftOf(day(0))!.id, { result: "found", entry: noSearch }, day(0));
    expect(listTasks(ctx).find((t) => t.id === r.task)!.notes).toContain("can't be searched");
    completeTask(asPerson(), r.task!, { decision: "use" }, day(1));
    const optOutSlugs = () => {
      const slugs: string[] = [];
      for (let o = nextJob(ctx, { kind: "optout" }, day(1)).job; o; o = nextJob(ctx, { kind: "optout" }, day(1)).job) {
        slugs.push((o as { broker: { slug: string } }).broker.slug);
        reportJob(ctx, o.id, { result: "submitted" } as never, day(1));
      }
      return slugs;
    };
    expect(optOutSlugs()).not.toContain(slug); // not household-wide
    completeTask(asPerson(), listTasks(ctx).find((t) => t.listingId === listingId)!.id, { decision: "match" }, day(1));
    expect(optOutSlugs()).toContain(slug);
  });

  test("a draft still waiting when the catalog takes the site over is closed with a notice", () => {
    const { slug } = offCatalogPage();
    const r = report(draftOf(day(0))!.id, { result: "found", entry: goodEntry }, day(0));
    writeFileSync(
      join(catalogDir, "otherlookup.yaml"),
      yaml("otherlookup").replaceAll("otherlookup.com", "otherlookup.net"),
    );
    expect(syncCatalog(ctx, catalogDir).adopted).toEqual([slug]);
    const t = listTasks(ctx).find((x) => x.id === r.task)!;
    expect(t.kind).toBe("notice");
    expect(listTasks(ctx).some((x) => x.kind === "draft_review")).toBe(false);
  });

  test("dont_use keeps the site by hand and it isn't drafted again", () => {
    const { slug } = offCatalogPage();
    const r = report(draftOf(day(0))!.id, { result: "found", entry: goodEntry }, day(0));
    completeTask(asPerson(), r.task!, { decision: "dont_use" }, day(1));
    expect(ctx.db.select().from(brokerTable).where(eq(brokerTable.slug, slug)).get()).toMatchObject({
      inCatalog: false,
      draftStatus: "rejected",
    });
    expect(listTasks(ctx).some((t) => t.kind === "off_catalog")).toBe(true);
    expect(draftOf(day(200))).toBeNull();
    expect(() => draftYaml(ctx, slug)).toThrow("No draft");
  });
});
