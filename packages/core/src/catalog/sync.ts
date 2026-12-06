import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { and, eq, inArray, isNull, notInArray } from "drizzle-orm";
import { audit } from "../audit";
import type { Context } from "../context";
import type { Tx } from "../db";
import { broker, listing, removalRequest, scan, task, webJob } from "../db/schema";
import { PdError } from "../errors";
import { onDomain } from "../job-common";
import { getSetting, setSetting } from "../settings";
import { loadCatalog } from "./load";
import type { BrokerEntry } from "./schema";

const DIGEST = "catalog.digest";
/** catalog_version of a placeholder broker: a site outside the catalog that a web search found a page on. */
export const OFF_CATALOG_VERSION = "off-catalog";
/** catalog_version of such a site once a person approved an agent's draft of its opt-out: used like a catalog entry. */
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

/** Where the broker YAML files live: PD_BROKERS_DIR, or brokers/ at the repo root. */
export function defaultBrokersDir(env: Record<string, string | undefined> = process.env): string {
  return env.PD_BROKERS_DIR ?? join(import.meta.dir, "..", "..", "..", "..", "brokers");
}

function entryVersion(dir: string, b: BrokerEntry): string {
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
        name: b.name,
        domain: b.domain,
        category: b.category,
        tier: b.tier,
        parentSlug: b.parent ?? null,
        optOutMethod: b.opt_out.method,
        needsEmailConfirm: b.opt_out.needs_email_confirm,
        needsId: b.opt_out.needs_id,
        recheckDays: b.recheck_days,
        catalogVersion: version,
        inCatalog: true,
        entry: b as unknown as Record<string, unknown>,
        updatedAt: new Date().toISOString(),
      };
      const before = existing.get(b.slug);
      if (!before) {
        tx.insert(broker).values(row).run();
        result.added.push(b.slug);
      } else if (before.catalogVersion !== version || !before.inCatalog) {
        tx.update(broker).set(row).where(eq(broker.slug, b.slug)).run();
        result.updated.push(b.slug);
      } else {
        result.unchanged++;
      }
    }
    // Pages a web search found on a site the catalog has since added move to the catalog
    // broker, with their history, so agents opt out there; the catalog entry replaces any
    // local draft. An open off-catalog question becomes a match review.
    for (const ph of tx.select().from(broker).where(inArray(broker.catalogVersion, LOCAL_VERSIONS)).all()) {
      const home = brokers.find((b) => onDomain(ph.domain, b.domain) || onDomain(b.domain, ph.domain));
      if (!home) continue;
      reopenAsMatchReview(tx, ph.slug, `${home.name} is in the catalog now, so an agent can opt out there.`);
      // A draft waiting for an answer isn't needed any more.
      tx.update(task)
        .set({ kind: "notice", notes: `${home.name} is in the catalog now, so this site's draft isn't needed.` })
        .where(and(eq(task.brokerSlug, ph.slug), eq(task.kind, "draft_review"), isNull(task.doneAt)))
        .run();
      for (const t of [listing, task, removalRequest, scan, webJob]) {
        tx.update(t).set({ brokerSlug: home.slug }).where(eq(t.brokerSlug, ph.slug)).run();
      }
      tx.delete(broker).where(eq(broker.slug, ph.slug)).run();
      result.adopted.push(ph.slug);
    }
    const slugs = brokers.map((b) => b.slug);
    // Placeholders aren't catalog entries that left; they stay while pages point at them.
    const gone = tx
      .select({ slug: broker.slug })
      .from(broker)
      .where(
        and(
          slugs.length ? notInArray(broker.slug, slugs) : undefined,
          notInArray(broker.catalogVersion, LOCAL_VERSIONS),
        ),
      )
      .all();
    for (const { slug } of gone) {
      const used =
        tx.select({ id: scan.id }).from(scan).where(eq(scan.brokerSlug, slug)).limit(1).get() ??
        tx.select({ id: listing.id }).from(listing).where(eq(listing.brokerSlug, slug)).limit(1).get();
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
