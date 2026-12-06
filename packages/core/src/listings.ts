import { and, desc, eq } from "drizzle-orm";
import { audit } from "./audit";
import type { Context } from "./context";
import { listing } from "./db/schema";

/** Listings for the board. URLs contain names, so they're decrypted only with `reveal`, which is logged. */
export function listListings(ctx: Context, opts: { personId?: string; reveal?: boolean } = {}) {
  const rows = ctx.db
    .select()
    .from(listing)
    .where(opts.personId ? and(eq(listing.personId, opts.personId)) : undefined)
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
    ...(opts.reveal ? { url: ctx.vault.open(l.urlSealed, "listing.url") } : {}),
  }));
}
