import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { and, eq, inArray, isNull, notInArray } from "drizzle-orm";
import { audit } from "../audit";
import { ACCOUNT_VERSION, COMPANY_VERSION } from "../companies";
import type { Context } from "../context";
import type { Tx } from "../db";
import { broker, listing, mailMessage, removalRequest, scan, task, webJob } from "../db/schema";
import { PdError } from "../errors";
import { addTask, fileSureListings, onDomain } from "../job-common";
import { getSetting, setSetting } from "../settings";
import { loadCatalog } from "./load";
import type { BrokerEntry } from "./schema";

const DIGEST = "catalog.digest";
/** catalog_version of a placeholder broker: a site outside the catalog that a web search found a page on. */
export const OFF_CATALOG_VERSION = "off-catalog";
/**
 * catalog_version of this machine's own entries: a site a person added in the
 * dashboard, or whose agent-drafted opt-out they approved. Used like a catalog
 * entry, kept in the database only, so updates and catalog syncs leave it be.
 */
export const LOCAL_DRAFT_VERSION = "local-draft";
/** Rows this machine made for sites outside the catalog files. A sync never treats them as entries that left. */
const LOCAL_VERSIONS = [OFF_CATALOG_VERSION, LOCAL_DRAFT_VERSION];

/** Open "not in the catalog" questions about a site's listings become ordinary match reviews. */
export function reopenAsMatchReview(tx: Tx, slug: string, why: string) {
  tx.update(task)
    .set({ kind: "review_match", notes: `${why} Is this listing this person?` })
    .where(and(eq(task.brokerSlug, slug), eq(task.kind, "off_catalog"), isNull(task.doneAt)))
    .run();
}

/** Slug for a site outside the shipped catalog. The prefix keeps it apart from catalog slugs; the hash keeps a-b.com and a.b-c.com apart. */
export const offCatalogSlug = (site: string) =>
  `site-${site.replace(/[^a-z0-9]+/g, "-")}-${createHash("sha256").update(site).digest("hex").slice(0, 6)}`;

/** A row for a site outside the catalog: named by its domain until someone knows better. Nothing scans it. */
export const placeholderRow = (site: string) => ({
  slug: offCatalogSlug(site),
  name: site,
  domain: site,
  category: "people_search",
  tier: 3,
  optOutMethod: "form" as const,
  recheckDays: 30,
  catalogVersion: OFF_CATALOG_VERSION,
  inCatalog: false,
});

/**
 * Open questions about adding a site (a draft to check, a new broker to add)
 * that something else has settled. With `why` (the catalog took the site over)
 * they become notices saying so; without, the person settled them themselves,
 * so they're closed.
 */
export function settleSiteQuestions(tx: Tx, slug: string, settled: { why: string } | { doneAt: string }) {
  tx.update(task)
    .set("why" in settled ? { kind: "notice", notes: settled.why } : { doneAt: settled.doneAt })
    .where(and(eq(task.brokerSlug, slug), inArray(task.kind, ["draft_review", "new_broker"]), isNull(task.doneAt)))
    .run();
}

/**
 * The row of the site outside the catalog on this domain, made if it isn't
 * there yet (named by `name`, else its domain).
 */
export function ensureOutsideSite(tx: Tx, domain: string, name?: string): string {
  const found = tx
    .select({ slug: broker.slug })
    .from(broker)
    .where(and(eq(broker.domain, domain), eq(broker.catalogVersion, OFF_CATALOG_VERSION)))
    .get();
  if (found) return found.slug;
  const row = placeholderRow(domain);
  tx.insert(broker)
    .values({ ...row, ...(name ? { name } : {}) })
    .onConflictDoNothing()
    .run();
  return row.slug;
}

/** The broker table's columns that come from an entry. */
export const entryColumns = (b: BrokerEntry) => ({
  name: b.name,
  category: b.category,
  tier: b.tier,
  parentSlug: b.parent ?? null,
  optOutMethod: b.opt_out.method,
  needsEmailConfirm: b.opt_out.needs_email_confirm,
  needsId: b.opt_out.needs_id,
  recheckDays: b.recheck_days,
  entry: b as unknown as Record<string, unknown>,
});

/** Where the broker YAML files live: PD_BROKERS_DIR, or brokers/ at the repo root. */
export function defaultBrokersDir(env: Record<string, string | undefined> = process.env): string {
  return env.PD_BROKERS_DIR ?? join(import.meta.dir, "..", "..", "..", "..", "brokers");
}

export function entryVersion(dir: string, b: BrokerEntry): string {
  const raw = readFileSync(join(dir, `${b.slug}.yaml`));
  return createHash("sha256").update(raw).digest("hex").slice(0, 12);
}

function catalogDigest(versions: string[]): string {
  return createHash("sha256").update(versions.join(",")).digest("hex").slice(0, 16);
}

export interface SyncResult {
  added: string[];
  updated: string[];
  removed: string[];
  kept: string[];
  /** Placeholders whose site the catalog now covers: their pages moved to the catalog broker. */
  adopted: string[];
  unchanged: number;
}

/**
 * Loads brokers/*.yaml into the broker table. A broker that left the catalog
 * is deleted unless scans or listings point at it; then it's kept and
 * reported, so history isn't lost.
 */
export function syncCatalog(ctx: Context, dir = defaultBrokersDir()): SyncResult {
  const { brokers, problems } = loadCatalog(dir);
  if (problems.length) {
    throw new PdError("catalog_invalid", `${problems.length} problem(s) in the broker catalog.`, { problems });
  }
  const existing = new Map(
    ctx.db
      .select()
      .from(broker)
      .all()
      .map((b) => [b.slug, b]),
  );
  const result: SyncResult = { added: [], updated: [], removed: [], kept: [], adopted: [], unchanged: 0 };
  const versions: string[] = [];

  ctx.db.transaction((tx) => {
    for (const b of brokers) {
      const version = entryVersion(dir, b);
      versions.push(`${b.slug}:${version}`);
      const row = {
        slug: b.slug,
        domain: b.domain,
        ...entryColumns(b),
        catalogVersion: version,
        inCatalog: true,
        updatedAt: new Date().toISOString(),
      };
      const before = existing.get(b.slug);
      if (!before) {
        tx.insert(broker).values(row).run();
        result.added.push(b.slug);
      } else if (before.catalogVersion !== version || !before.inCatalog) {
        // A person's edit stands; only the version moves on, so the dashboard can say the shipped file changed.
        // So does this install's own entry under a slug the release brings back: it becomes an edit of it.
        const edited =
          before.editedFrom ?? (before.catalogVersion === LOCAL_DRAFT_VERSION ? LOCAL_DRAFT_VERSION : null);
        const set = edited
          ? { catalogVersion: version, inCatalog: true, editedFrom: edited, updatedAt: row.updatedAt }
          : { ...row, editedFrom: null };
        tx.update(broker).set(set).where(eq(broker.slug, b.slug)).run();
        result.updated.push(b.slug);
      } else {
        result.unchanged++;
      }
    }
    // Pages a web search found on a site the catalog has since added move to the catalog
    // broker, with their history, so agents opt out there; the catalog entry replaces any
    // entry of this machine's own (the person is told). An open off-catalog question
    // becomes a match review.
    for (const ph of tx.select().from(broker).where(inArray(broker.catalogVersion, LOCAL_VERSIONS)).all()) {
      const home = brokers.find((b) => onDomain(ph.domain, b.domain) || onDomain(b.domain, ph.domain));
      if (!home) continue;
      reopenAsMatchReview(tx, ph.slug, `${home.name} is in the catalog now, so an agent can opt out there.`);
      // A draft or an add waiting for an answer isn't needed any more.
      settleSiteQuestions(tx, ph.slug, {
        why: `${home.name} is in the catalog now, so nothing more is needed for this site.`,
      });
      if (ph.catalogVersion === LOCAL_DRAFT_VERSION) {
        addTask(tx, new Date().toISOString(), {
          kind: "notice",
          brokerSlug: home.slug,
          notes: `${home.name} is in the shipped catalog now, so its entry replaced the one this install had for ${ph.domain}. Agents use the shipped one from now on; edit it under Broker catalog if something in yours was better.`,
        });
      }
      for (const t of [listing, task, removalRequest, scan, webJob, mailMessage]) {
        tx.update(t).set({ brokerSlug: home.slug }).where(eq(t.brokerSlug, ph.slug)).run();
      }
      fileSureListings(tx, home.slug, new Date().toISOString());
      tx.delete(broker).where(eq(broker.slug, ph.slug)).run();
      result.adopted.push(ph.slug);
    }
    const slugs = brokers.map((b) => b.slug);
    // Placeholders aren't catalog entries that left; they stay while pages point at them.
    const gone = tx
      .select({ slug: broker.slug, editedFrom: broker.editedFrom })
      .from(broker)
      .where(
        and(
          slugs.length ? notInArray(broker.slug, slugs) : undefined,
          notInArray(broker.catalogVersion, [...LOCAL_VERSIONS, COMPANY_VERSION, ACCOUNT_VERSION]),
        ),
      )
      .all();
    for (const { slug, editedFrom } of gone) {
      // A person's edit of an entry that left the shipped catalog stays, as this machine's own.
      if (editedFrom) {
        tx.update(broker)
          .set({ catalogVersion: LOCAL_DRAFT_VERSION, editedFrom: null, inCatalog: true })
          .where(eq(broker.slug, slug))
          .run();
        result.kept.push(slug);
        continue;
      }
      const used =
        tx.select({ id: scan.id }).from(scan).where(eq(scan.brokerSlug, slug)).limit(1).get() ??
        tx.select({ id: listing.id }).from(listing).where(eq(listing.brokerSlug, slug)).limit(1).get() ??
        tx
          .select({ id: removalRequest.id })
          .from(removalRequest)
          .where(eq(removalRequest.brokerSlug, slug))
          .limit(1)
          .get() ??
        tx.select({ id: mailMessage.id }).from(mailMessage).where(eq(mailMessage.brokerSlug, slug)).limit(1).get();
      if (used) {
        tx.update(broker).set({ inCatalog: false }).where(eq(broker.slug, slug)).run();
        result.kept.push(slug);
      } else {
        tx.delete(broker).where(eq(broker.slug, slug)).run();
        result.removed.push(slug);
      }
    }
  });

  setSetting(ctx.db, DIGEST, catalogDigest(versions));
  if (result.added.length || result.updated.length || result.removed.length || result.adopted.length) {
    audit(ctx.db, ctx.actor, "catalog.sync", "broker", null, {
      added: result.added.length,
      updated: result.updated.length,
      removed: result.removed.length,
      adopted: result.adopted.length,
    });
  }
  return result;
}

/** Syncs only when the files on disk differ from what was last loaded. */
export function syncCatalogIfChanged(ctx: Context, dir = defaultBrokersDir()): SyncResult | null {
  const { brokers } = loadCatalog(dir);
  const digest = catalogDigest(brokers.map((b) => `${b.slug}:${entryVersion(dir, b)}`));
  if (getSetting<string>(ctx.db, DIGEST) === digest) return null;
  return syncCatalog(ctx, dir);
}

/** Brokers in the database, catalog order, without their full entries. */
export function listBrokers(ctx: Context) {
  return ctx.db
    .select()
    .from(broker)
    .orderBy(broker.tier, broker.slug)
    .all()
    .map(({ entry, ...b }) => ({
      ...b,
      searchable: Boolean((entry as { search?: unknown }).search),
      honors: (entry as { opt_out?: { honors?: string } }).opt_out?.honors ?? "everyone",
    }));
}
