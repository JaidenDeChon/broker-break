import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import {
  catalogEntry,
  catalogList,
  catalogNewSite,
  removeCatalogEntry,
  requestCatalogDraft,
  resetCatalogEntry,
  saveCatalogEntry,
} from "../src/catalog/manage";
import { syncCatalog } from "../src/catalog/sync";
import { type Context, initialize, openContext } from "../src/context";
import { broker, listing } from "../src/db/schema";
import { draftYaml } from "../src/drafts";
import { nextJob, reportJob } from "../src/jobs";
import { addPerson } from "../src/people";
import { completeTask, listTasks } from "../src/tasks";
import { tempPaths } from "./helpers";

const yaml = (slug: string, extra = "") => `
slug: ${slug}
name: ${slug}
domain: ${slug}.com
category: people_search
tier: 1
${extra}
search:
  url: https://${slug}.com/name/{name_slug}
  by: [name]
opt_out:
  method: form
  url: https://${slug}.com/optout
recheck_days: 30
sources:
  - title: test
    url: https://example.org
`;

const entry = (domain: string, more: Record<string, unknown> = {}) => ({
  name: "New Lookup",
  domain,
  category: "people_search",
  tier: 3,
  search: { url: `https://${domain}/name/{name_slug}`, by: ["name"] },
  opt_out: { method: "form", url: `https://${domain}/optout`, needs: ["listing_url", "optout_email"] },
  recheck_days: 30,
  sources: [{ title: "The site", url: `https://${domain}/` }],
  ...more,
});

let paths: ReturnType<typeof tempPaths>;
let dir: string;
let ctx: Context;
const person = (): Context => ({ ...ctx, actor: "dashboard" });
const day = (n: number) => new Date(Date.UTC(2026, 11, 7 + n, 12));
const source = (slug: string) => catalogList(ctx).find((s) => s.slug === slug)?.source;

beforeEach(async () => {
  paths = tempPaths();
  dir = mkdtempSync(join(tmpdir(), "pd-brokers-"));
  writeFileSync(join(dir, "lookupco.yaml"), yaml("lookupco", "covers: [brandco.com]"));
  writeFileSync(join(dir, "otherco.yaml"), yaml("otherco"));
  process.env.PD_BROKERS_DIR = dir;
  await initialize(paths, { actor: "test" });
  ctx = await openContext(paths, "claude-code");
  syncCatalog(ctx, dir);
});

afterEach(() => {
  paths.cleanup();
  rmSync(dir, { recursive: true, force: true });
  delete process.env.PD_BROKERS_DIR;
});

describe("adding a site", () => {
  test("a person's site joins the catalog, kept in the database through syncs", () => {
    const saved = saveCatalogEntry(person(), undefined, { entry: entry("www.newlookup.com") });
    expect(saved).toMatchObject({ source: "local", domain: "newlookup.com" });
    expect(saved.slug).toStartWith("site-newlookup-com-");
    const row = ctx.db.select().from(broker).where(eq(broker.slug, saved.slug)).get()!;
    expect(row).toMatchObject({ inCatalog: true, name: "New Lookup", tier: 3 });

    // An update that changes the shipped files leaves it alone.
    writeFileSync(join(dir, "otherco.yaml"), yaml("otherco").replace("tier: 1", "tier: 2"));
    expect(syncCatalog(ctx, dir).removed).toEqual([]);
    expect(source(saved.slug)).toBe("local");
  });

  test("only people change the catalog", () => {
    expect(() => saveCatalogEntry(ctx, undefined, { entry: entry("newlookup.com") })).toThrow("Only a person");
    expect(() => requestCatalogDraft(ctx, { domain: "newlookup.com" })).toThrow("Only a person");
  });

  test("refuses a site the catalog covers, naming the entry to edit", () => {
    expect(() => catalogNewSite(person(), "people.lookupco.com")).toThrow("covered by lookupco");
    expect(() => saveCatalogEntry(person(), undefined, { entry: entry("brandco.com") })).toThrow("covered by lookupco");
  });

  test("names each problem, from the form or from YAML", () => {
    expect(() =>
      saveCatalogEntry(person(), undefined, { entry: entry("newlookup.com", { recheck_days: 400 }) }),
    ).toThrow("recheck_days");
    expect(() => saveCatalogEntry(person(), undefined, { yaml: "name: [" })).toThrow("isn't valid YAML");
    expect(() =>
      saveCatalogEntry(person(), undefined, { entry: entry("newlookup.com", { parent: "nobody" }) }),
    ).toThrow('parent "nobody"');
  });

  test("a site outside the catalog keeps its row when a person writes its entry", () => {
    const asked = requestCatalogDraft(person(), { domain: "newlookup.com" }, day(0));
    expect(asked).toMatchObject({ source: "outside", draftStatus: "requested" });
    expect(catalogNewSite(person(), "newlookup.com").slug).toBe(asked.slug);
    const saved = saveCatalogEntry(person(), undefined, { entry: entry("newlookup.com") }, day(0));
    expect(saved).toMatchObject({ slug: asked.slug, source: "local", draftStatus: null });
  });
});

describe("editing a shipped entry", () => {
  test("stands through syncs, says when the shipped file changed, and resets", () => {
    const shipped = catalogEntry(ctx, "otherco");
    const edited = saveCatalogEntry(
      person(),
      "otherco",
      { entry: { ...shipped.entry, name: "Other Co (mine)", domain: "elsewhere.com" } },
      day(0),
      dir,
    );
    // The domain stays the site's own.
    expect(edited).toMatchObject({ source: "edited", name: "Other Co (mine)", domain: "otherco.com" });
    expect(edited.shippedChanged).toBe(false);

    writeFileSync(join(dir, "otherco.yaml"), yaml("otherco").replace("tier: 1", "tier: 2"));
    syncCatalog(ctx, dir);
    expect(catalogEntry(ctx, "otherco")).toMatchObject({ name: "Other Co (mine)", tier: 1, shippedChanged: true });
    expect(draftYaml(ctx, "otherco")).toContain("slug: otherco");

    const reset = resetCatalogEntry(person(), "otherco", dir);
    expect(reset).toMatchObject({ source: "shipped", name: "otherco", tier: 2 });
    expect(() => resetCatalogEntry(person(), "otherco", dir)).toThrow("nothing to reset");
  });

  test("saving it unchanged, or changed back, keeps it following the shipped file", () => {
    const shipped = catalogEntry(ctx, "otherco");
    expect(saveCatalogEntry(person(), "otherco", { entry: shipped.entry }, day(0), dir).source).toBe("shipped");
    saveCatalogEntry(person(), "otherco", { entry: { ...shipped.entry, name: "Mine" } }, day(0), dir);
    expect(saveCatalogEntry(person(), "otherco", { entry: shipped.entry }, day(0), dir).source).toBe("shipped");
  });

  test("an edited entry that leaves the shipped catalog stays, as this install's own, and an edit if it returns", () => {
    saveCatalogEntry(
      person(),
      "otherco",
      { yaml: yaml("otherco").replace("name: otherco", "name: Mine") },
      day(0),
      dir,
    );
    unlinkSync(join(dir, "otherco.yaml"));
    expect(syncCatalog(ctx, dir).kept).toEqual(["otherco"]);
    expect(catalogEntry(ctx, "otherco")).toMatchObject({ source: "local", name: "Mine" });
    writeFileSync(join(dir, "otherco.yaml"), yaml("otherco"));
    syncCatalog(ctx, dir);
    expect(catalogEntry(ctx, "otherco")).toMatchObject({ source: "edited", name: "Mine", shippedChanged: true });
  });

  test("shipped entries can't be removed, only edited", () => {
    expect(() => removeCatalogEntry(person(), "otherco")).toThrow("Only sites added on this install");
  });
});

describe("removing a site of this install's own", () => {
  test("without history it's deleted; with history it goes back outside the catalog", () => {
    const a = saveCatalogEntry(person(), undefined, { entry: entry("alookup.com") });
    expect(removeCatalogEntry(person(), a.slug)).toMatchObject({ removed: true });
    expect(source(a.slug)).toBeUndefined();

    const b = saveCatalogEntry(person(), undefined, { entry: entry("blookup.com") });
    const jane = addPerson(ctx, {
      displayName: "Jane",
      jurisdiction: "AZ",
      consent: true,
      identifiers: [{ kind: "name", value: "Jane Doe" }],
    });
    ctx.db
      .insert(listing)
      .values({
        id: "lst_test",
        personId: jane.id,
        brokerSlug: b.slug,
        urlSealed: ctx.vault.seal("https://blookup.com/p/1", "listing.url"),
        urlHash: "x",
        status: "found",
      } as never)
      .run();
    expect(removeCatalogEntry(person(), b.slug)).toMatchObject({ keptAsOutside: true });
    expect(catalogList(ctx).find((s) => s.slug === b.slug)).toMatchObject({
      source: "outside",
      draftStatus: "rejected",
    });
  });
});

describe("a new broker the watch found", () => {
  test("Draft asks an agent; Use puts its draft in the catalog", () => {
    addPerson(ctx, {
      displayName: "Jane",
      jurisdiction: "AZ",
      consent: true,
      identifiers: [{ kind: "name", value: "Jane Doe" }],
    });
    const watch = nextJob(ctx, { kind: "watch" }, day(0)).job!;
    const r = reportJob(
      ctx,
      watch.id,
      { result: "found", brokers: [{ name: "Fresh Lookup", domain: "freshlookup.com" }] } as never,
      day(0),
    ) as { tasks: string[] };
    const ask = listTasks(person(), { guide: true }).find((t) => t.id === r.tasks[0])!;
    expect(ask.guide?.links[0]?.url).toBe("https://freshlookup.com");
    // Nothing is drafted until the person asks.
    expect(nextJob(ctx, { kind: "draft" }, day(0)).job).toBeNull();

    completeTask(person(), ask.id, { decision: "draft" }, day(0));
    const job = nextJob(ctx, { kind: "draft" }, day(0)).job as { id: string; site: { domain: string } };
    expect(job.site.domain).toBe("freshlookup.com");
    const drafted = reportJob(
      ctx,
      job.id,
      {
        result: "found",
        entry: {
          name: "Fresh Lookup",
          category: "people_search",
          opt_out: { method: "form", url: "https://freshlookup.com/optout", needs: ["listing_url"] },
        },
      } as never,
      day(0),
    ) as { task: string };
    completeTask(person(), drafted.task, { decision: "use" }, day(1));
    expect(catalogList(ctx).find((s) => s.domain === "freshlookup.com")).toMatchObject({ source: "local" });
  });

  test("asking again runs a new draft at once, and never strands one waiting for an answer", () => {
    const asked = requestCatalogDraft(person(), { domain: "againlookup.com" }, day(0));
    const draftJob = () => nextJob(ctx, { kind: "draft" }, day(1)).job as { id: string } | null;
    const first = draftJob()!;
    const r = reportJob(
      ctx,
      first.id,
      {
        result: "found",
        entry: {
          name: "Again",
          category: "people_search",
          opt_out: { method: "form", url: "https://againlookup.com/x" },
        },
      } as never,
      day(1),
    ) as { task: string };
    expect(() => requestCatalogDraft(person(), { domain: "againlookup.com" }, day(1))).toThrow("waiting for you");
    expect(listTasks(ctx).some((t) => t.id === r.task && !t.doneAt)).toBe(true);
    completeTask(person(), r.task, { decision: "dont_use" }, day(1));
    requestCatalogDraft(person(), { slug: asked.slug }, day(1));
    expect(draftJob()).not.toBeNull();
  });

  test("a site that's another's parent can't be removed", () => {
    const parent = saveCatalogEntry(person(), undefined, { entry: entry("parentlookup.com") });
    saveCatalogEntry(person(), undefined, { entry: entry("childlookup.com", { parent: parent.slug }) });
    expect(() => removeCatalogEntry(person(), parent.slug)).toThrow("names this site as its parent");
  });

  test("an agent that finds no opt-out tells the person who asked", () => {
    const asked = requestCatalogDraft(person(), { domain: "nolookup.com" }, day(0));
    const job = nextJob(ctx, { kind: "draft" }, day(0)).job!;
    reportJob(ctx, job.id, { result: "not_found" } as never, day(0));
    const notice = listTasks(ctx).find((t) => t.brokerSlug === asked.slug)!;
    expect(notice.kind).toBe("notice");
    expect(notice.notes).toContain("add it yourself");
    expect(catalogEntry(ctx, asked.slug).draftStatus).toBeNull();
  });

  test("a site the shipped catalog adds later replaces this install's entry, with a notice", () => {
    const mine = saveCatalogEntry(person(), undefined, { entry: entry("newco.com") });
    writeFileSync(join(dir, "newco.yaml"), yaml("newco"));
    expect(syncCatalog(ctx, dir).adopted).toEqual([mine.slug]);
    expect(source(mine.slug)).toBeUndefined();
    expect(listTasks(ctx).some((t) => t.kind === "notice" && t.notes?.includes("shipped catalog now"))).toBe(true);
  });
});
