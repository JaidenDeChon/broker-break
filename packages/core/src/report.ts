import { eq } from "drizzle-orm";
import { audit } from "./audit";
import { listBreaches } from "./breaches";
import type { Context } from "./context";
import { broker, listing, removalRequest } from "./db/schema";
import { freezeStatus } from "./freeze";
import { getPerson } from "./people";

/**
 * One person's record of what was found and every request sent, for printing
 * or keeping. Names sites and dates, never listing URLs or identifier values
 * other than the person's display name.
 */
export function personReport(ctx: Context, personId: string, now = new Date()) {
  const p = getPerson(ctx, personId, { reveal: false });
  const brokers = new Map(
    ctx.db
      .select({ slug: broker.slug, name: broker.name, domain: broker.domain })
      .from(broker)
      .all()
      .map((b) => [b.slug, b]),
  );
  const site = (slug: string) => ({
    broker: brokers.get(slug)?.name ?? slug,
    domain: brokers.get(slug)?.domain ?? null,
  });
  const listings = ctx.db
    .select()
    .from(listing)
    .where(eq(listing.personId, personId))
    .all()
    .map((l) => ({
      id: l.id,
      ...site(l.brokerSlug),
      status: l.status,
      firstSeen: l.firstSeen,
      statusChangedAt: l.statusChangedAt ?? l.firstSeen,
    }))
    .sort((a, b) => a.broker.localeCompare(b.broker) || a.firstSeen.localeCompare(b.firstSeen));
  const requests = ctx.db
    .select()
    .from(removalRequest)
    .where(eq(removalRequest.personId, personId))
    .all()
    .map((r) => ({
      id: r.id,
      listingId: r.listingId,
      ...site(r.brokerSlug),
      method: r.method,
      sentAt: r.submittedAt ?? r.issuedAt,
      result: r.result,
      confirmationRef: r.confirmationRef,
      outcome: r.outcome,
      outcomeAt: r.outcomeAt,
    }))
    .sort((a, b) => a.sentAt.localeCompare(b.sentAt));
  audit(ctx.db, ctx.actor, "report.view", "person", personId, { listings: listings.length, requests: requests.length });
  return {
    person: { id: p.id, displayName: p.displayName, jurisdiction: p.jurisdiction },
    generatedAt: now.toISOString(),
    totals: {
      listings: listings.length,
      removed: listings.filter((l) => l.status === "removed").length,
      requests: requests.length,
    },
    listings,
    requests,
    breaches: listBreaches(ctx, personId).map(({ personId: _, ...b }) => b),
    freezes: freezeStatus(ctx, personId).map((b) => ({ id: b.id, name: b.name, core: b.core, frozenAt: b.frozenAt })),
  };
}
