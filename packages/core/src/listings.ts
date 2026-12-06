import { and, desc, eq } from "drizzle-orm";
import { audit } from "./audit";
import { syncCatalogIfChanged } from "./catalog/sync";
import type { Context } from "./context";
import { broker, listing, person } from "./db/schema";
import { PdError } from "./errors";
import { newId } from "./ids";
import { entryOf, normalizeListingUrl, onDomain } from "./job-common";

/** Listings for the board. URLs contain names, so they're decrypted only with `reveal`, which is logged. */
export function listListings(ctx: Context, opts: { personId?: string; reveal?: boolean } = {}) {
  const rows = ctx.db
    .select()
    .from(listing)
    .where(opts.personId ? eq(listing.personId, opts.personId) : undefined)
    .orderBy(desc(listing.lastSeen))
    .all();
  if (opts.reveal)
    audit(ctx.db, ctx.actor, "listing.reveal", "listing", null, {
      count: rows.length,
      personId: opts.personId ?? null,
    });
  return rows.map((l) => ({
    id: l.id,
    personId: l.personId,
    broker: l.brokerSlug,
    status: l.status,
    matched: l.matchedIdentifiers,
    confidence: l.matchConfidence,
    hasEvidence: Boolean(l.snapshotPath),
    firstSeen: l.firstSeen,
    lastSeen: l.lastSeen,
    statusChangedAt: l.statusChangedAt ?? l.firstSeen,
    ...(opts.reveal ? { url: ctx.vault.open(l.urlSealed, "listing.url") } : {}),
  }));
}

/**
 * Adds a listing a person found themselves, such as an Ancestry record that
 * only shows to signed-in accounts. It's queued for opt-out like any other.
 */
export function addListing(ctx: Context, personId: string, brokerSlug: string, rawUrl: string) {
  if (!ctx.db.select({ id: person.id }).from(person).where(eq(person.id, personId)).get()) {
    throw new PdError("person_not_found", `No person with id ${personId}.`);
  }
  syncCatalogIfChanged(ctx);
  const b = ctx.db
    .select()
    .from(broker)
    .where(and(eq(broker.slug, brokerSlug), eq(broker.inCatalog, true)))
    .get();
  if (!b) throw new PdError("broker_not_found", `No broker ${brokerSlug} in the catalog.`);
  if (!entryOf(b).search) {
    throw new PdError("broker_wide", `${b.name} can't be searched; every person gets one opt-out there already.`);
  }
  const url = normalizeListingUrl(rawUrl);
  if (!onDomain(new URL(url).hostname, b.domain)) {
    throw new PdError("invalid_listing_url", `The listing isn't on ${b.domain}.`);
  }
  const urlHash = ctx.vault.hash(url, `listing.url:${personId}`);
  const existing = ctx.db
    .select({ id: listing.id })
    .from(listing)
    .where(and(eq(listing.personId, personId), eq(listing.urlHash, urlHash)))
    .get();
  if (existing) throw new PdError("listing_exists", `That listing is already recorded as ${existing.id}.`);
  const id = newId("lst");
  ctx.db
    .insert(listing)
    .values({
      id,
      personId,
      brokerSlug,
      urlSealed: ctx.vault.seal(url, "listing.url"),
      urlHash,
      matchedIdentifiers: [],
      matchConfidence: 100,
      status: "found",
    })
    .run();
  audit(ctx.db, ctx.actor, "listing.add", "listing", id, { personId, broker: brokerSlug });
  return { id, personId, broker: brokerSlug, status: "found" as const };
}
