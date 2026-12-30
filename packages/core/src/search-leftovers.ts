import { and, eq } from "drizzle-orm";
import { audit, requirePerson } from "./audit";
import type { Context } from "./context";
import { broker, listing } from "./db/schema";
import { DAY } from "./job-common";
import { getPerson } from "./people";

/**
 * After a site takes a listing down, a search engine can go on showing the old
 * result for a while. Google and Bing each have a public form that drops it
 * sooner. They forget gone pages by themselves in time, so these links are
 * there for anyone who wants it faster, and never become a task.
 *
 * Adapted from f-ck_data_brokers (MIT), see THIRD_PARTY_NOTICES.md.
 */

/** A removed listing is offered for this long. By then search engines have normally looked at the page again. */
export const LEFTOVER_DAYS = 90;

/** Neither form takes the page's address in its link, so the person pastes it. */
export const LEFTOVER_FORMS = [
  {
    engine: "google",
    name: "Google",
    link: "https://search.google.com/search-console/remove-outdated-content",
    help: "https://support.google.com/websearch/answer/6349986",
  },
  {
    engine: "bing",
    name: "Bing",
    // DuckDuckGo gets most of its results from Bing, so this covers it too.
    link: "https://www.bing.com/webmasters/tools/contentremoval",
    help: "https://duckduckgo.com/duckduckgo-help-pages/results/can-a-result-be-removed",
  },
] as const;

/** Someone's removed listings, newest first, with the address to paste into each form. Their addresses hold names, so each look is logged. */
export function leftoverLinks(ctx: Context, personId: string, now = new Date()) {
  requirePerson(ctx.actor, "see removed listings' addresses");
  getPerson(ctx, personId, { reveal: false });
  const since = new Date(now.getTime() - LEFTOVER_DAYS * DAY).toISOString();
  const pages = ctx.db
    .select({ l: listing, name: broker.name })
    .from(listing)
    .innerJoin(broker, eq(broker.slug, listing.brokerSlug))
    .where(and(eq(listing.personId, personId), eq(listing.status, "removed")))
    .all()
    .map(({ l, name }) => ({
      listingId: l.id,
      broker: name,
      removedAt: l.statusChangedAt ?? l.lastSeen,
      url: ctx.vault.open(l.urlSealed, "listing.url"),
    }))
    .filter((p) => p.removedAt >= since)
    .sort((a, b) => b.removedAt.localeCompare(a.removedAt));
  audit(ctx.db, ctx.actor, "listing.reveal", "listing", null, {
    count: pages.length,
    personId,
    reason: "search_leftovers",
  });
  return { forms: LEFTOVER_FORMS, days: LEFTOVER_DAYS, pages };
}
