import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { eq, notInArray } from "drizzle-orm";
import { audit } from "../audit";
import type { Context } from "../context";
import { broker, listing, scan } from "../db/schema";
import { PdError } from "../errors";
import { getSetting, setSetting } from "../settings";
import { loadCatalog } from "./load";
import type { BrokerEntry } from "./schema";

const DIGEST = "catalog.digest";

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
  const result: SyncResult = { added: [], updated: [], removed: [], kept: [], unchanged: 0 };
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
    const slugs = brokers.map((b) => b.slug);
    const gone = tx
      .select({ slug: broker.slug })
      .from(broker)
      .where(slugs.length ? notInArray(broker.slug, slugs) : undefined)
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
  if (result.added.length || result.updated.length || result.removed.length) {
    audit(ctx.db, ctx.actor, "catalog.sync", "broker", null, {
      added: result.added.length,
      updated: result.updated.length,
      removed: result.removed.length,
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
