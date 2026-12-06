import { eq } from "drizzle-orm";
import { audit } from "./audit";
import { listBreaches } from "./breaches";
import type { Context } from "./context";
import { broker, listing, type RequestResult, removalRequest } from "./db/schema";
import { freezeStatus } from "./freeze";
import { getPerson } from "./people";

/**
/** Requests a site accepted. The rest were tried (blocked, refused, waiting on a person) but not sent. */
const SENT: readonly (RequestResult | null)[] = ["submitted", "awaiting_confirmation"];

/**
 * One person's record of what was found and every request tried, for printing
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
      /** When it was sent, or for one never sent, when it was tried. */
      at: r.submittedAt ?? r.issuedAt,
      sent: SENT.includes(r.result),
      result: r.result,
      confirmationRef: r.confirmationRef,
      outcome: r.outcome,
      outcomeAt: r.outcomeAt,
    }))
    .sort((a, b) => a.at.localeCompare(b.at));
  audit(ctx.db, ctx.actor, "report.view", "person", personId, { listings: listings.length, requests: requests.length });
  return {
    person: { id: p.id, displayName: p.displayName, jurisdiction: p.jurisdiction },
    generatedAt: now.toISOString(),
    totals: {
      listings: listings.length,
      removed: listings.filter((l) => l.status === "removed").length,
      requests: requests.length,
      sent: requests.filter((r) => r.sent).length,
    },
    listings,
    requests,
    // A breach that hit two of their addresses is listed once.
    breaches: [...new Map(listBreaches(ctx, personId).map(({ personId: _, ...b }) => [b.name, b])).values()],
    freezes: freezeStatus(ctx, personId).map((b) => ({ id: b.id, name: b.name, core: b.core, frozenAt: b.frozenAt })),
  };
}
