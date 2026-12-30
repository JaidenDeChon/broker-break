import { and, eq, gte, inArray, isNotNull } from "drizzle-orm";
import { agentProblem } from "./agent-config";
import type { Context } from "./context";
import {
  broker,
  type CaseOutcome,
  type ListingStatus,
  listing,
  type MESSAGE_CHANNELS,
  privacyCase,
  type RequestResult,
  removalRequest,
  scan,
} from "./db/schema";
import { DAY } from "./job-common";
import { listPeople } from "./people";

/**
 * What one calendar month came to, and the monthly message that says so:
 * what was removed, what came back, and whether Broker Break is still running.
 * The message asks for nothing and takes no answer. It holds counts, display
 * names and company names, never a listing's address or an identifier.
 */

/** A calendar month in the household's time zone, like "2026-12". */
export type Month = string;

const MONTHS_PER_YEAR = 12;
const pad = (n: number) => String(n).padStart(2, "0");

/** The month `by` months after one, or before it when `by` is negative. */
export function shiftMonth(month: Month, by: number): Month {
  const [year, m] = month.split("-").map(Number) as [number, number];
  const months = year * MONTHS_PER_YEAR + (m - 1) + by;
  return `${Math.floor(months / MONTHS_PER_YEAR)}-${pad((months % MONTHS_PER_YEAR) + 1)}`;
}

/** Reads an instant off a wall clock in a time zone. */
export function wallClock(timeZone: string) {
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  });
  return (at: string | Date) => {
    const parts = Object.fromEntries(format.formatToParts(new Date(at)).map((p) => [p.type, p.value]));
    return { month: `${parts.year}-${parts.month}` as Month, day: Number(parts.day), hour: Number(parts.hour) };
  };
}

const nameOfMonth = (month: Month, year: boolean) =>
  new Date(`${month}-01T00:00:00Z`).toLocaleDateString("en-US", {
    month: "long",
    ...(year ? { year: "numeric" } : {}),
    timeZone: "UTC",
  });

/* The numbers ------------------------------------------------------------------- */

const SENT: readonly (RequestResult | null)[] = ["submitted", "awaiting_confirmation"];
/** A listing that came back and is filed again by itself. */
const QUEUED: readonly ListingStatus[] = ["reappeared", "pending_approval"];
const COMPANY_DONE: CaseOutcome[] = ["deleted", "opted_out"];

/** Sites named in the message, most listings first. One outside the catalog isn't named: its address can hold a name. */
interface Sites {
  names: string[];
  /** Whether there are more than `names` holds. */
  more: boolean;
}

export interface MonthlyResults {
  month: Month;
  /** Listings removed, by person. Only people with at least one. */
  removed: { person: string; count: number; sites: Sites }[];
  cameBack: {
    count: number;
    /** A new request already went out. */
    refiled: number;
    /** A new request goes out by itself. The rest can't be filed again. */
    queued: number;
    sites: Sites;
  };
  /** Companies that answered a letter by deleting someone's details, or no longer selling them. */
  companiesDone: number;
  /** Searches that got an answer, the sites they were on, and the ones that didn't get through. */
  searches: { done: number; sites: number; stopped: number };
  /** Whether the AI can search right now. Its problem isn't repeated in a message: the fix is on the Overview. */
  agentReady: boolean;
}

const NAMED_SITES = 3;

function sitesOf(ctx: Context, slugs: string[]): Sites {
  const counts = new Map<string, number>();
  for (const s of slugs) counts.set(s, (counts.get(s) ?? 0) + 1);
  const known = new Map(
    ctx.db
      .select({ slug: broker.slug, name: broker.name })
      .from(broker)
      .where(and(eq(broker.inCatalog, true), inArray(broker.slug, [...counts.keys()])))
      .all()
      .map((b) => [b.slug, b.name]),
  );
  const names = [...counts]
    .sort(([a, m], [b, n]) => n - m || a.localeCompare(b))
    .flatMap(([slug]) => known.get(slug) ?? [])
    .slice(0, NAMED_SITES);
  return { names, more: counts.size > names.length };
}

/** Every zone is within a day of UTC, so this start is never too late for the month. */
const looseStart = (month: Month) => new Date(Date.parse(`${month}-01T00:00:00Z`) - DAY).toISOString();

export function monthlyResults(ctx: Context, month: Month, timeZone: string): MonthlyResults {
  const clock = wallClock(timeZone);
  const start = looseStart(month);
  const during = (at: string | null): at is string => at !== null && at >= start && clock(at).month === month;

  const listings = ctx.db.select().from(listing).all();
  const requests = ctx.db.select().from(removalRequest).where(isNotNull(removalRequest.listingId)).all();
  // A person can also say a page is gone (one outside the catalog), which leaves no request behind.
  const goneIds = new Set([
    ...requests.filter((r) => r.outcome === "removed" && during(r.outcomeAt)).map((r) => r.listingId),
    ...listings.filter((l) => l.status === "removed" && during(l.statusChangedAt)).map((l) => l.id),
  ]);
  const gone = listings.filter((l) => goneIds.has(l.id));
  const removed = listPeople(ctx)
    .map((p) => {
      const theirs = gone.filter((l) => l.personId === p.id);
      return {
        person: p.displayName,
        count: theirs.length,
        sites: sitesOf(
          ctx,
          theirs.map((l) => l.brokerSlug),
        ),
      };
    })
    .filter((p) => p.count);

  const back = listings.flatMap((l) =>
    l.status !== "dismissed" && during(l.reappearedAt) ? [{ ...l, since: l.reappearedAt }] : [],
  );
  const refiled = back.filter((l) =>
    requests.some((r) => r.listingId === l.id && SENT.includes(r.result) && (r.submittedAt ?? "") >= l.since),
  );
  const queued = back.filter((l) => !refiled.includes(l) && QUEUED.includes(l.status));

  const scans = ctx.db
    .select({ site: scan.brokerSlug, at: scan.finishedAt, result: scan.result })
    .from(scan)
    .where(gte(scan.finishedAt, start))
    .all()
    .filter((s) => during(s.at));
  const done = scans.filter((s) => s.result === "found" || s.result === "not_found");

  return {
    month,
    removed,
    cameBack: {
      count: back.length,
      refiled: refiled.length,
      queued: queued.length,
      sites: sitesOf(
        ctx,
        back.map((l) => l.brokerSlug),
      ),
    },
    companiesDone: ctx.db
      .select({ closedAt: privacyCase.closedAt })
      .from(privacyCase)
      .where(and(inArray(privacyCase.outcome, COMPANY_DONE), gte(privacyCase.closedAt, start)))
      .all()
      .filter((c) => during(c.closedAt)).length,
    searches: { done: done.length, sites: new Set(done.map((s) => s.site)).size, stopped: scans.length - done.length },
    agentReady: !agentProblem(ctx),
  };
}

/* The words --------------------------------------------------------------------- */

type Channel = (typeof MESSAGE_CHANNELS)[number];

/** A household bigger than this gets its first people by name and the rest as a count, so a message stays short. */
const NAMED_PEOPLE = 8;

const counted = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const total = (r: MonthlyResults) => r.removed.reduce((n, p) => n + p.count, 0);

function listed({ names, more }: Sites): string {
  const all = more ? [...names, names.length ? "others" : "smaller sites"] : names;
  return all.length > 1 ? `${all.slice(0, -1).join(", ")} and ${all.at(-1)}` : (all[0] ?? "");
}

/** "14 listings removed, 2 came back": an email's subject, and how a text starts. */
function headline(r: MonthlyResults): string {
  const removed = total(r);
  if (!removed && !r.cameBack.count) return "nothing removed, nothing came back";
  return [
    removed ? `${counted(removed, "listing")} removed` : "nothing removed",
    r.cameBack.count ? `${r.cameBack.count} came back` : "nothing came back",
  ].join(", ");
}

/** What happens to the listings that came back. */
function refiling({ count, refiled, queued }: MonthlyResults["cameBack"]): string {
  const stuck = count - refiled - queued;
  if (refiled === count) {
    if (count === 1) return "A new removal request went out.";
    return `New removal requests went out for ${count === 2 ? "both" : "all of them"}.`;
  }
  return [
    ...(refiled ? [`${counted(refiled, "new removal request")} went out.`] : []),
    ...(queued ? [`${counted(queued, "new removal request")} ${queued === 1 ? "is" : "are"} next in line.`] : []),
    ...(stuck ? [`${stuck} couldn't be filed again, so ${stuck === 1 ? "it's" : "they're"} still up.`] : []),
  ].join(" ");
}

/** Whether searches got through that month and still can: only then does the message say all is well. */
const healthy = (r: MonthlyResults) => r.searches.done > 0 && r.agentReady;

/** Whether Broker Break is still running, said only as far as it's true. */
function running(r: MonthlyResults, month: string): string {
  const { done, sites, stopped } = r.searches;
  const finished = `finished ${counted(done, "search", "searches")} on ${counted(sites, "site")} in ${month}`;
  if (healthy(r)) return `Broker Break is still running. It ${finished}.`;
  const said = done ? `Broker Break ${finished}.` : `Broker Break is on, but no search finished in ${month}.`;
  if (!r.agentReady) {
    return `${said} Searches are on hold now, because the AI that does them isn't ready. The Overview in Broker Break says what it needs.`;
  }
  if (!stopped) return said;
  return `${said} ${counted(stopped, "search", "searches")} ${stopped === 1 ? "was" : "were"} stopped by the sites or an error. Each is tried again by itself.`;
}

/** The message, for the place it goes: a short text, or an email or Discord message with a line per person. */
export function monthlyMessage(r: MonthlyResults, channel: Channel): { subject: string; text: string } {
  const month = nameOfMonth(r.month, false);
  const subject = `Broker Break in ${month}: ${headline(r)}`;
  if (channel === "sms") {
    const refiled = r.cameBack.count ? ` ${refiling(r.cameBack)}` : "";
    const companies = r.companiesDone
      ? ` ${counted(r.companiesDone, "company", "companies")} deleted your details.`
      : "";
    return { subject, text: `${subject}.${refiled}${companies} ${running(r, month)}` };
  }
  const removed = total(r);
  const unnamed = r.removed.slice(NAMED_PEOPLE);
  const blocks = [
    // An email's subject already says this.
    ...(channel === "discord" ? [`**Broker Break in ${nameOfMonth(r.month, true)}**`] : []),
    removed
      ? [
          `${counted(removed, "listing")} ${removed === 1 ? "was" : "were"} removed:`,
          ...r.removed.slice(0, NAMED_PEOPLE).map((p) => `- ${p.person}: ${p.count}, on ${listed(p.sites)}`),
          ...(unnamed.length
            ? [
                `- ${counted(unnamed.length, "other person", "other people")}: ${unnamed.reduce((n, p) => n + p.count, 0)}`,
              ]
            : []),
        ].join("\n")
      : "Nothing was removed.",
    r.cameBack.count
      ? `${counted(r.cameBack.count, "listing")} came back, on ${listed(r.cameBack.sites)}. ${refiling(r.cameBack)}`
      : "Nothing came back.",
    ...(r.companiesDone
      ? [
          `${counted(r.companiesDone, "company", "companies")} answered that they deleted someone's details or stopped selling them.`,
        ]
      : []),
    `${running(r, month)}${healthy(r) ? " There's nothing for you to do." : ""}`,
  ];
  return { subject, text: blocks.join("\n\n") };
}
