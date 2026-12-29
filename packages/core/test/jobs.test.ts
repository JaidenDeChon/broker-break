import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recentEvents } from "../src/audit";
import { syncCatalog } from "../src/catalog/sync";
import { type Context, initialize, openContext } from "../src/context";
import { task } from "../src/db/schema";
import { readEvidence } from "../src/evidence";
import {
  fillTemplate,
  type NextOptions,
  nextJob as nextAny,
  normalizeListingUrl,
  reportJob as reportAny,
  type reportScan,
  type ScanJob,
  type ScanReport,
} from "../src/jobs";
import { listListings } from "../src/listings";
import { answerTask } from "../src/messaging";
import { addPerson } from "../src/people";
import { listUserSettings, setUserSetting, tokenUsage } from "../src/settings-keys";
import { completeTask, listTasks } from "../src/tasks";
import { quietMonitoring, tempPaths } from "./helpers";

const broker = (slug: string, extra = "") => `
slug: ${slug}
name: ${slug}
domain: ${slug}.com
category: people_search
tier: 1
${extra}
search:
  url: https://${slug}.com/name/{name_slug}/{city_slug}
  by: [name]
opt_out:
  method: form
  url: https://${slug}.com/optout
recheck_days: 30
sources:
  - title: test
    url: https://example.org
`;

// These tests cover scans; opt-outs have their own file.
const nextJob = (c: Context, o: NextOptions = {}, now?: Date) =>
  nextAny(c, { kind: "scan", ...o }, now) as ReturnType<typeof nextAny> & { job: ScanJob | null };
const reportJob = (c: Context, id: string, r: ScanReport, now?: Date) =>
  reportAny(c, id, r, now) as ReturnType<typeof reportScan>;

let paths: ReturnType<typeof tempPaths>;
let catalogDir: string;
let ctx: Context;
/** The same install, as a person at the CLI: only people finish tasks. */
const asPerson = (): Context => ({ ...ctx, actor: "cli" });

beforeEach(async () => {
  paths = tempPaths();
  catalogDir = mkdtempSync(join(tmpdir(), "pd-brokers-"));
  writeFileSync(join(catalogDir, "parentco.yaml"), broker("parentco"));
  writeFileSync(join(catalogDir, "childco.yaml"), broker("childco", "parent: parentco"));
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
    identifiers: [
      { kind: "name", value: "Jane Q Doe" },
      { kind: "city", value: "Tempe, AZ" },
      { kind: "city", value: "Mesa, AZ", current: false },
      { kind: "dob", value: "1990-06-15" },
      { kind: "email", value: "jane@example.com" },
      { kind: "phone", value: "6025550100" },
      { kind: "relative", value: "John Doe" },
    ],
  });
  quietMonitoring(ctx, p.id);
  return p;
};

describe("pd next", () => {
  test("syncs the catalog and hands out a parent company first, with only the data the search uses", () => {
    const p = jane();
    const { job, catalogSynced } = nextJob(ctx, {}, new Date("2026-12-06T12:00:00Z"));
    expect(catalogSynced).toBe(true);
    expect(job?.broker.slug).toBe("parentco");
    expect(job?.personId).toBe(p.id);
    expect(job?.search.names).toEqual(["Jane Q Doe"]);
    expect(job?.search.cities).toEqual(["Tempe, AZ"]);
    expect(job?.search.urls).toEqual(["https://parentco.com/name/jane-q-doe/tempe-az"]);
    expect(job?.search.emails).toBeUndefined();
    expect(job?.search.phones).toBeUndefined();
    expect(job?.match).toEqual({ age: 36, pastCities: ["Mesa, AZ"], relatives: ["John Doe"] });
    expect(JSON.stringify(job)).not.toContain("1990");
  });

  test("leases a job so it isn't handed out twice, then nothing is due", () => {
    jane();
    const now = new Date("2026-12-06T12:00:00Z");
    const a = nextJob(ctx, {}, now).job!;
    const b = nextJob(ctx, {}, now).job!;
    expect(new Set([a.broker.slug, b.broker.slug])).toEqual(new Set(["parentco", "childco"]));
    expect(nextJob(ctx, {}, now).job).toBeNull();
  });

  test("an expired lease is handed out again", () => {
    jane();
    nextJob(ctx, {}, new Date("2026-12-06T12:00:00Z"));
    nextJob(ctx, {}, new Date("2026-12-06T12:00:00Z"));
    expect(nextJob(ctx, {}, new Date("2026-12-06T15:00:00Z")).job).not.toBeNull();
  });

  test("re-scans after the sweep interval, sooner when a listing is open", () => {
    jane();
    const day = (n: number) => new Date(Date.UTC(2026, 11, 6 + n, 12));
    const a = nextJob(ctx, {}, day(0)).job!;
    reportJob(
      ctx,
      a.id,
      { result: "found", listings: [{ url: `https://${a.broker.slug}.com/p/1`, matched: ["name"], confidence: 90 }] },
      day(0),
    );
    const b = nextJob(ctx, {}, day(0)).job!;
    reportJob(ctx, b.id, { result: "not_found" }, day(0));
    expect(nextJob(ctx, {}, day(6)).job).toBeNull();
    const recheck = nextJob(ctx, {}, day(7)).job!;
    expect(recheck.broker.slug).toBe(a.broker.slug);
    reportJob(ctx, recheck.id, { result: "not_found" }, day(7));
    setUserSetting(ctx, "frequency.full_sweep_days", "10");
    expect(nextJob(ctx, {}, day(10)).job?.broker.slug).toBe(b.broker.slug);
  });

  test("skips people without a legal name and says why", () => {
    addPerson(ctx, { displayName: "Nick", jurisdiction: "AZ", consent: true });
    const r = nextJob(ctx, {}, new Date());
    expect(r.job).toBeNull();
    expect(r.skipped?.[0]?.reason).toContain("legal name");
  });

  test("inactive people get no jobs", () => {
    addPerson(ctx, {
      displayName: "Sam",
      jurisdiction: "AZ",
      consent: false,
      identifiers: [{ kind: "name", value: "Sam Roe" }],
    });
    expect(nextJob(ctx, {}, new Date()).job).toBeNull();
  });

  test("logs what kinds of data were handed out, never the values", () => {
    jane();
    nextJob(ctx);
    const issued = recentEvents(ctx.db).find((e) => e.action === "job.issue");
    expect(issued?.actor).toBe("claude-code");
    expect(JSON.stringify(issued)).not.toContain("Jane");
    expect(issued?.details).toMatchObject({ handedOut: { names: 1, cities: 1, age: true } });
  });
});

describe("pd report", () => {
  test("confident listings are found; uncertain ones become review tasks", () => {
    jane();
    const job = nextJob(ctx).job!;
    const r = reportJob(ctx, job.id, {
      result: "found",
      listings: [
        { url: "https://www.PARENTCO.com/p/jane-doe/#top", matched: ["name", "city", "age"], confidence: 92 },
        { url: "https://parentco.com/p/jane-doe-2", matched: ["name"], confidence: 40 },
      ],
    });
    expect(r.listings.map((l) => l.status)).toEqual(["found", "needs_human"]);
    expect(r.tasks).toHaveLength(1);
    const listed = listListings(ctx, { reveal: true });
    expect(listed.map((l) => l.url).sort()).toEqual([
      "https://parentco.com/p/jane-doe",
      "https://parentco.com/p/jane-doe-2",
    ]);
    expect(listListings(ctx)[0]).not.toHaveProperty("url");
  });

  test("a review decides between found and dismissed", () => {
    jane();
    const job = nextJob(ctx).job!;
    reportJob(ctx, job.id, {
      result: "found",
      listings: [
        { url: "https://parentco.com/p/a", matched: ["name"], confidence: 30 },
        { url: "https://parentco.com/p/b", matched: ["name"], confidence: 30 },
      ],
    });
    const [t1, t2] = listTasks(ctx);
    expect(t1!.decisions).toEqual(["match", "not_match"]);
    expect(() => completeTask(asPerson(), t1!.id)).toThrow(/decision/);
    completeTask(asPerson(), t1!.id, { decision: "match" });
    completeTask(asPerson(), t2!.id, { decision: "not_match" });
    expect(
      listListings(ctx)
        .map((l) => l.status)
        .sort(),
    ).toEqual(["dismissed", "found"]);
    expect(listTasks(ctx)).toEqual([]);
  });

  test("a removed listing found again becomes reappeared", () => {
    jane();
    const day = (n: number) => new Date(Date.UTC(2026, 11, 6 + n, 12));
    const first = nextJob(ctx, {}, day(0)).job!;
    const url = `https://${first.broker.slug}.com/p/1`;
    const { listings } = reportJob(
      ctx,
      first.id,
      { result: "found", listings: [{ url, matched: ["name"], confidence: 90 }] },
      day(0),
    );
    ctx.db.$client.prepare("UPDATE listing SET status = 'removed' WHERE id = ?").run(listings[0]!.id);
    reportJob(ctx, nextJob(ctx, {}, day(0)).job!.id, { result: "not_found" }, day(0));
    const again = nextJob(ctx, {}, day(31)).job!;
    const r = reportJob(
      ctx,
      again.id,
      { result: "found", listings: [{ url, matched: ["name"], confidence: 90 }] },
      day(31),
    );
    expect(r.listings[0]).toMatchObject({ id: listings[0]!.id, status: "reappeared", isNew: false });
    // Kept for the monthly message, which counts it after its status has moved on.
    const kept = ctx.db.$client.prepare("SELECT reappeared_at FROM listing WHERE id = ?").get(listings[0]!.id);
    expect(kept).toEqual({ reappeared_at: day(31).toISOString() });
  });

  test("stores evidence encrypted", () => {
    jane();
    const job = nextJob(ctx).job!;
    const shot = join(catalogDir, "shot.png");
    writeFileSync(shot, "PNG-BYTES-Jane-Q-Doe");
    const r = reportJob(ctx, job.id, {
      result: "found",
      listings: [{ url: "https://parentco.com/p/1", matched: ["name"], confidence: 90, evidence: shot }],
    });
    const row = ctx.db.$client.prepare("SELECT snapshot_path FROM listing").get() as { snapshot_path: string };
    const raw = Bun.file(join(paths.dataDir, row.snapshot_path));
    expect(raw.size).toBeGreaterThan(0);
    expect(new TextDecoder().decode(readEvidence(ctx, row.snapshot_path, r.listings[0]!.id))).toBe(
      "PNG-BYTES-Jane-Q-Doe",
    );
  });

  test("a blocked search becomes one search-by-hand task with the search links", () => {
    jane();
    const day = (n: number, h = 12) => new Date(Date.UTC(2026, 11, 6 + n, h));
    const job = nextJob(ctx, {}, day(0)).job!;
    reportJob(ctx, job.id, { result: "blocked" }, day(0));
    const [t] = listTasks(ctx);
    expect(t!.kind).toBe("search");
    expect(t!.decisions).toEqual(["found", "not_listed", "skip"]);
    // Agents (and pd task list without --links) never get the links: they hold names.
    expect(t).not.toHaveProperty("guide");
    expect(() => listTasks(ctx, { guide: true })).toThrow(/Only a person/);
    const [g] = listTasks(asPerson(), { guide: true });
    expect(g!.guide!.takesListingUrls).toBe(true);
    expect(g!.guide!.links.map((l) => l.url)).toEqual(job.search.urls);
    expect(recentEvents(ctx.db, 5).some((e) => e.action === "task.reveal")).toBe(true);
    reportJob(ctx, nextJob(ctx, {}, day(0)).job!.id, { result: "not_found" }, day(0));
    // Blocked again the next day: still one task.
    const again = nextJob(ctx, {}, day(1, 13)).job!;
    expect(again.broker.slug).toBe(job.broker.slug);
    reportJob(ctx, again.id, { result: "blocked" }, day(1, 13));
    expect(listTasks(ctx)).toHaveLength(1);
    // Once the agent gets through, the person needn't search it.
    reportJob(ctx, nextJob(ctx, {}, day(2, 14)).job!.id, { result: "not_found" }, day(2, 14));
    expect(listTasks(ctx)).toEqual([]);
  });

  test("a hand search confirms an unsure match and won't revive a dismissed one", () => {
    jane();
    const day = (n: number, h = 12) => new Date(Date.UTC(2026, 11, 6 + n, h));
    const job = nextJob(ctx, {}, day(0)).job!;
    const slug = job.broker.slug;
    reportJob(
      ctx,
      job.id,
      {
        result: "found",
        listings: [
          { url: `https://${slug}.com/p/a`, matched: ["name", "city"], confidence: 50 },
          { url: `https://${slug}.com/p/b`, matched: ["name"], confidence: 30 },
        ],
      },
      day(0),
    );
    const review = listTasks(ctx).find((t) => t.kind === "review_match")!;
    completeTask(asPerson(), listTasks(ctx).find((t) => t.id !== review.id)!.id, { decision: "not_match" });
    // The site turns the agent away later; the person searches it.
    ctx.db.insert(task).values({ id: "tsk_hand", kind: "search", personId: review.personId, brokerSlug: slug }).run();
    expect(() =>
      completeTask(asPerson(), "tsk_hand", { decision: "found", urls: [`https://${slug}.com/p/b`] }),
    ).toThrow(/not this person/);
    const done = completeTask(asPerson(), "tsk_hand", { decision: "found", urls: [`https://${slug}.com/p/a`] }, day(2));
    expect(done).toMatchObject({ listings: [{ status: "found", isNew: false }] });
    // Its review is answered, and the agent's matched signals are kept.
    expect(listTasks(ctx)).toEqual([]);
    expect(listListings(ctx).find((l) => l.status === "found")!.matched).toEqual(["name", "city"]);
  });

  test("a person's own search brings listings onto the board and counts as the site's scan", () => {
    jane();
    const day = (n: number, h = 12) => new Date(Date.UTC(2026, 11, 6 + n, h));
    const job = nextJob(ctx, {}, day(0)).job!;
    reportJob(ctx, job.id, { result: "blocked" }, day(0));
    const [t] = listTasks(ctx);
    const slug = job.broker.slug;
    expect(() => completeTask(ctx, t!.id, { decision: "not_listed" })).toThrow(/person/);
    expect(() => completeTask(asPerson(), t!.id, { decision: "found" })).toThrow(/at least one listing/);
    expect(() => completeTask(asPerson(), t!.id, { decision: "found", urls: ["https://other.com/x"] })).toThrow(
      /isn't/,
    );
    expect(() => completeTask(asPerson(), t!.id, { decision: "skip", urls: [`https://${slug}.com/x`] })).toThrow(
      /Only a search answered found/,
    );
    const done = completeTask(
      asPerson(),
      t!.id,
      { decision: "found", urls: [`${slug}.com/p/jane`, `https://www.${slug}.com/p/jane/`] },
      day(0, 13),
    );
    expect(done).toHaveProperty("listings");
    const listed = listListings(ctx, { reveal: true });
    expect(listed.map((l) => [l.url, l.status, l.broker])).toEqual([[`https://${slug}.com/p/jane`, "found", slug]]);
    // The person answered for the site, so the agent doesn't search it again until the next sweep.
    const next = nextJob(ctx, {}, day(2)).job;
    expect(next?.broker.slug).not.toBe(slug);
  });

  test("a messaging reply with a listing's address answers a search", () => {
    jane();
    const job = nextJob(ctx).job!;
    reportJob(ctx, job.id, { result: "blocked" });
    const t = ctx.db.select().from(task).get()!;
    const discord = { ...ctx, actor: "discord" };
    expect(answerTask(discord, "msg_none", t, "found", new Date())).toMatch(/at least one listing/);
    expect(answerTask(discord, "msg_none", t, `it's <https://${job.broker.slug}.com/p/jane>.`, new Date())).toBeNull();
    expect(listListings(ctx).map((l) => l.status)).toEqual(["found"]);
  });

  test("not listed records a search that found nothing; skip leaves it to the agent", () => {
    jane();
    const day = (n: number, h = 12) => new Date(Date.UTC(2026, 11, 6 + n, h));
    const a = nextJob(ctx, {}, day(0)).job!;
    reportJob(ctx, a.id, { result: "blocked" }, day(0));
    const b = nextJob(ctx, {}, day(0)).job!;
    reportJob(ctx, b.id, { result: "blocked" }, day(0));
    const task = (slug: string) => listTasks(ctx).find((t) => t.brokerSlug === slug)!;
    const ta = task(a.broker.slug);
    const tb = task(b.broker.slug);
    completeTask(asPerson(), ta!.id, { decision: "not_listed" }, day(0, 13));
    completeTask(asPerson(), tb!.id, { decision: "skip" }, day(0, 13));
    expect(listListings(ctx)).toEqual([]);
    // Only the skipped site is due again after a day.
    expect(nextJob(ctx, {}, day(1, 13)).job?.broker.slug).toBe(b.broker.slug);
    expect(nextJob(ctx, {}, day(1, 13)).job).toBeNull();
  });

  test("rejects bad reports", () => {
    jane();
    const job = nextJob(ctx).job!;
    expect(() => reportJob(ctx, job.id, { result: "found" })).toThrow(/at least one listing/);
    expect(() =>
      reportJob(ctx, job.id, {
        result: "found",
        listings: [{ url: "https://other.com/x", matched: [], confidence: 90 }],
      }),
    ).toThrow(/isn't on/);
    expect(() =>
      reportJob(ctx, job.id, {
        result: "found",
        listings: [{ url: "https://parentco.com/x", matched: [], confidence: 900 }],
      }),
    ).toThrow(/0 to 100/);
    expect(() => reportJob(ctx, "scn_nope", { result: "not_found" })).toThrow(/No job/);
    reportJob(ctx, job.id, { result: "not_found" });
    expect(() => reportJob(ctx, job.id, { result: "not_found" })).toThrow(/already reported/);
  });
});

describe("review fixes", () => {
  const day = (n: number, h = 12) => new Date(Date.UTC(2026, 11, 6 + n, h));

  test("a blocked search is retried after a day, not after the full sweep", () => {
    jane();
    const a = nextJob(ctx, {}, day(0)).job!;
    reportJob(ctx, a.id, { result: "blocked" }, day(0));
    const b = nextJob(ctx, {}, day(0)).job!;
    reportJob(ctx, b.id, { result: "not_found" }, day(0));
    expect(nextJob(ctx, {}, day(0, 23)).job).toBeNull();
    expect(nextJob(ctx, {}, day(1, 13)).job?.broker.slug).toBe(a.broker.slug);
  });

  test("a broker that left the catalog isn't scanned again", () => {
    jane();
    const a = nextJob(ctx, {}, day(0)).job!;
    reportJob(ctx, a.id, { result: "not_found" }, day(0));
    rmSync(join(catalogDir, `${a.broker.slug}.yaml`));
    if (a.broker.slug === "parentco") writeFileSync(join(catalogDir, "childco.yaml"), broker("childco"));
    const later = [nextJob(ctx, {}, day(40)).job, nextJob(ctx, {}, day(40)).job];
    expect(later.map((j) => j?.broker.slug)).not.toContain(a.broker.slug);
  });

  test("matched accepts signal kinds only, so values can't be stored", () => {
    jane();
    const job = nextJob(ctx).job!;
    expect(() =>
      reportJob(ctx, job.id, {
        result: "found",
        listings: [{ url: "https://parentco.com/p/1", matched: ["Jane Q Doe"], confidence: 90 }],
      }),
    ).toThrow(/signal kinds only/);
  });

  test("errors don't echo listing URLs or evidence paths", () => {
    jane();
    const job = nextJob(ctx).job!;
    const attempt = (l: { url: string; evidence?: string }) => {
      try {
        reportJob(ctx, job.id, { result: "found", listings: [{ matched: ["name"], confidence: 90, ...l }] });
      } catch (e) {
        return (e as Error).message;
      }
      return "";
    };
    expect(attempt({ url: "not a url jane-doe" })).not.toContain("jane");
    expect(attempt({ url: "https://parentco.com/p/1", evidence: "/tmp/jane-doe.png" })).not.toContain("jane");
  });

  test("a failed report leaves no evidence files behind", () => {
    jane();
    const job = nextJob(ctx).job!;
    const shot = join(catalogDir, "shot.png");
    writeFileSync(shot, "x");
    expect(() =>
      reportJob(ctx, job.id, {
        result: "found",
        listings: [
          { url: "https://parentco.com/p/1", matched: ["name"], confidence: 90, evidence: shot },
          {
            url: "https://parentco.com/p/2",
            matched: ["name"],
            confidence: 90,
            evidence: join(catalogDir, "missing.png"),
          },
        ],
      }),
    ).toThrow();
    const dir = join(paths.dataDir, "evidence");
    const files = existsSync(dir)
      ? readdirSync(dir, { recursive: true }).filter((f) => String(f).endsWith(".sealed"))
      : [];
    expect(files).toEqual([]);
  });

  test("an expired job that was handed out again can't be reported", () => {
    jane();
    const first = nextJob(ctx, {}, day(0)).job!;
    nextJob(ctx, {}, day(0));
    const again = nextJob(ctx, {}, day(0, 15)).job!;
    expect(again.broker.slug).toBe(first.broker.slug);
    expect(() => reportJob(ctx, first.id, { result: "not_found" })).toThrow(/expired/);
    reportJob(ctx, again.id, { result: "not_found" });
  });
});

describe("days in a lane", () => {
  test("a status change stamps when it happened; listings without one count from first seen", () => {
    jane();
    const found = new Date("2026-11-01T00:00:00Z");
    const job = nextJob(ctx, {}, found).job!;
    reportJob(
      ctx,
      job.id,
      { result: "found", listings: [{ url: "https://parentco.com/p/a", matched: ["name"], confidence: 30 }] },
      found,
    );
    const [before] = listListings(ctx);
    expect(before!.status).toBe("needs_human");
    expect(before!.statusChangedAt).toBe(before!.firstSeen);

    const reviewed = new Date("2026-11-20T12:00:00Z");
    completeTask(asPerson(), listTasks(ctx)[0]!.id, { decision: "match" }, reviewed);
    const [after] = listListings(ctx);
    expect(after!.status).toBe("found");
    expect(after!.statusChangedAt).toBe(reviewed.toISOString());
  });
});

describe("helpers", () => {
  test("fillTemplate encodes values and refuses missing ones", () => {
    expect(fillTemplate("https://x.com/?n={full_name}", { full_name: "Jane Doe" })).toBe("https://x.com/?n=Jane%20Doe");
    expect(fillTemplate("https://x.com/{phone}", {})).toBeNull();
  });

  test("normalizeListingUrl", () => {
    expect(normalizeListingUrl("HTTPS://WWW.Example.com/a/b/#x")).toBe("https://example.com/a/b");
    expect(() => normalizeListingUrl("ftp://x")).toThrow();
  });

  test("token usage labels", () => {
    expect(tokenUsage("frequency.full_sweep_days", 30, 30)).toBe("low");
    expect(tokenUsage("frequency.full_sweep_days", 7, 30)).toBe("medium");
    expect(tokenUsage("frequency.full_sweep_days", 1, 30)).toBe("very high");
    expect(listUserSettings(ctx).map((s) => s.key)).toContain("frequency.full_sweep_days");
  });

  test("frequency settings list their choices, including a value set by hand", () => {
    const sweep = () => listUserSettings(ctx).find((s) => s.key === "frequency.full_sweep_days")!;
    expect(sweep().choices?.map((c) => c.days)).toEqual([1, 3, 7, 14, 30, 60, 90]);
    expect(sweep().choices?.every((c) => typeof c.tokenUsage === "string")).toBe(true);
    setUserSetting(ctx, "frequency.full_sweep_days", "5");
    expect(sweep().choices?.map((c) => c.days)).toEqual([1, 3, 5, 7, 14, 30, 60, 90]);
    expect(listUserSettings(ctx).find((s) => s.key === "optout.send_id_without_asking")).not.toHaveProperty("choices");
  });

  test("syncCatalog removes a broker that left the catalog, keeps one with history", () => {
    jane();
    syncCatalog(ctx, catalogDir);
    const job = nextJob(ctx).job!;
    reportJob(ctx, job.id, { result: "not_found" });
    rmSync(join(catalogDir, "parentco.yaml"));
    writeFileSync(join(catalogDir, "childco.yaml"), broker("childco"));
    rmSync(join(catalogDir, "childco.yaml"));
    const r = syncCatalog(ctx, catalogDir);
    expect(r.kept).toEqual(["parentco"]);
    expect(r.removed).toEqual(["childco"]);
  });
});
