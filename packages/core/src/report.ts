import { and, eq, ne, or } from "drizzle-orm";
import { audit } from "./audit";
import { listBreaches } from "./breaches";
import { LOCAL_DRAFT_VERSION } from "./catalog/sync";
import { COMPANY_VERSION } from "./companies";
import type { Context } from "./context";
import {
  broker,
  type CaseOutcome,
  type ListingStatus,
  listing,
  privacyCase,
  type RequestResult,
  removalRequest,
} from "./db/schema";
import { freezeStatus } from "./freeze";
import { getPerson } from "./people";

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

const DATE_LENGTH = "2026-12-29".length;
const dateOf = (iso: string) => iso.slice(0, DATE_LENGTH);

/** What came of each listing, in the words a shared report uses. */
const LISTING_WORDS: Record<ListingStatus, string> = {
  found: "found",
  pending_approval: "found",
  submitted: "asked to remove",
  awaiting_confirmation: "asked to remove",
  removed: "removed",
  reappeared: "came back",
  needs_human: "still up",
  failed: "still up",
  dismissed: "not them",
};

/**
 * One person's results to post or send to anyone: company names, dates and
 * counts. It leaves out everything about the person: name, state, listing
 * addresses, ids, reference numbers and which breaches they were in. Sites
 * found outside the shipped catalog are only counted, since a site's own address can
 * hold someone's name.
 */
export function shareableReport(ctx: Context, personId: string, now = new Date()) {
  getPerson(ctx, personId, { reveal: false });
  const names = new Map(
    ctx.db
      .select({ slug: broker.slug, name: broker.name })
      .from(broker)
      // Public names only: a site added here, or a company someone has an account with, says something about them.
      .where(
        or(
          and(eq(broker.inCatalog, true), ne(broker.catalogVersion, LOCAL_DRAFT_VERSION)),
          eq(broker.catalogVersion, COMPANY_VERSION),
        ),
      )
      .all()
      .map((b) => [b.slug, b.name]),
  );
  const listings = ctx.db
    .select()
    .from(listing)
    .where(eq(listing.personId, personId))
    .all()
    .filter((l) => l.status !== "dismissed");
  const sent = ctx.db
    .select()
    .from(removalRequest)
    .where(eq(removalRequest.personId, personId))
    .all()
    .filter((r) => SENT.includes(r.result));

  const cases = ctx.db.select().from(privacyCase).where(eq(privacyCase.personId, personId)).all();
  const companies = [...names]
    .map(([slug, company]) => {
      const theirs = listings.filter((l) => l.brokerSlug === slug);
      const letter = cases.filter((c) => c.brokerSlug === slug).sort((a, b) => b.openedAt.localeCompare(a.openedAt))[0];
      const outcomes: Record<string, number> = {};
      for (const l of theirs) outcomes[LISTING_WORDS[l.status]] = (outcomes[LISTING_WORDS[l.status]] ?? 0) + 1;
      return {
        company,
        listings: theirs.length,
        outcomes,
        /** Where the latest letter to it stands. */
        letter: letter ? (letter.outcome ? OUTCOME_WORDS[letter.outcome] : LETTER_OPEN) : null,
        firstFound: theirs.map((l) => dateOf(l.firstSeen)).sort()[0] ?? null,
        requestsSent: sent
          .filter((r) => r.brokerSlug === slug)
          .map((r) => dateOf(r.submittedAt ?? r.issuedAt))
          .sort(),
        lastRemoved:
          theirs
            .filter((l) => l.status === "removed")
            .map((l) => dateOf(l.statusChangedAt ?? l.lastSeen))
            .sort()
            .at(-1) ?? null,
      };
    })
    .filter((c) => c.listings || c.requestsSent.length)
    .sort((a, b) => a.company.localeCompare(b.company));
  const report = {
    generatedOn: dateOf(now.toISOString()),
    totals: {
      companies: companies.length,
      listings: listings.length,
      removed: listings.filter((l) => l.status === "removed").length,
      requestsSent: sent.length,
    },
    companies,
    /** Listings on sites outside the catalog, unnamed. */
    otherSites: { listings: listings.filter((l) => !names.has(l.brokerSlug)).length },
  };
  audit(ctx.db, ctx.actor, "report.share", "person", personId, { companies: companies.length });
  return { report, text: shareableText(report) };
}

/** What came of a letter, in the words a shared report uses. */
const OUTCOME_WORDS: Record<CaseOutcome, string> = {
  deleted: "says it deleted the data",
  opted_out: "says it stopped selling the data",
  no_record: "says it has no data",
  form_filed: "its own form was sent",
  refused: "refused",
  no_answer: "never answered",
  unreachable: "couldn't be reached",
};
const LETTER_OPEN = "no final answer yet";

const counted = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** What a removed listing is called in LISTING_WORDS. It leads each company's line. */
const GONE = "removed";

function shareableText(r: {
  generatedOn: string;
  totals: { companies: number; listings: number; removed: number; requestsSent: number };
  companies: {
    company: string;
    outcomes: Record<string, number>;
    letter: string | null;
    firstFound: string | null;
    requestsSent: string[];
    lastRemoved: string | null;
  }[];
  otherSites: { listings: number };
}): string {
  const line = (c: (typeof r.companies)[number]) =>
    `${c.company}: ${[
      ...Object.entries(c.outcomes)
        .sort(([a], [b]) => Number(b === GONE) - Number(a === GONE) || a.localeCompare(b))
        .map(([what, n]) => `${counted(n, "listing")} ${what}`),
      ...(c.firstFound ? [`first found ${c.firstFound}`] : []),
      ...(c.requestsSent.length
        ? [`${counted(c.requestsSent.length, "request")} sent, last ${c.requestsSent.at(-1)}`]
        : []),
      ...(c.letter ? [c.letter] : []),
      ...(c.lastRemoved ? [`last removal ${c.lastRemoved}`] : []),
    ].join("; ")}.`;
  return `${[
    `Data broker removals, as of ${r.generatedOn}`,
    "",
    `${counted(r.totals.listings, "listing")} found, ${r.totals.removed} removed. ${counted(r.totals.requestsSent, "request")} sent. ${counted(r.totals.companies, "company", "companies")} in all.`,
    ...(r.companies.length ? ["", ...r.companies.map(line)] : []),
    ...(r.otherSites.listings ? ["", `Also ${counted(r.otherSites.listings, "listing")} on smaller sites.`] : []),
    "",
    "Made with Broker Break. No personal details are in this report.",
  ].join("\n")}\n`;
}
