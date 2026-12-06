import { createHash } from "node:crypto";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { audit } from "./audit";
import { OFF_CATALOG_VERSION } from "./catalog/sync";
import type { Context } from "./context";
import { broker, webJob } from "./db/schema";
import { PdError } from "./errors";
import { newId } from "./ids";
import {
  addTask,
  type BrokerRow,
  DAY,
  entryOf,
  HOUR,
  identifiersFor,
  leaseCutoff,
  leaseExpiry,
  matchHints,
  onDomain,
  RETRY_AFTER_HOURS,
  type RunnerOptions,
  removeIfInside,
  searchablePeople,
  searchTerms,
  withEvidence,
} from "./job-common";
import { checkFoundReport, type PreparedListing, prepareListings, recordListing, type ScanReport } from "./scans";
import { getSetting, setSetting } from "./settings";
import { resolveSetting } from "./settings-keys";

/**
 * Monitoring beyond the catalog:
 * - discover: search the open web for a person. Pages on catalog brokers become
 *   listings like a scan's; pages on other sites go to the person, who can opt
 *   out there by hand.
 * - watch: look for data brokers the catalog is missing, and tell the household.
 * - setup reminders: one-time steps a person does in their own accounts, like
 *   Google's "Results about you" alerts.
 */

/** A web search reports at most this many pages. */
export const MAX_WEB_HITS = 25;
/** A watch suggests at most this many brokers at a time. */
export const MAX_WATCH_BROKERS = 20;
const MAX_QUERIES = 8;
/** Where a watch looks for brokers. BADBOOL is kept up to date by hand and cited by the catalog. */
export const WATCH_SOURCES = ["https://github.com/yaelwrites/Big-Ass-Data-Broker-Opt-Out-List"];
/** Domains a watch already suggested, so the household hears about each one once. */
const SUGGESTED = "watch.suggested";
/** Per person: the id of the "Results about you" task, once it's been made. */
export const RESULTS_ABOUT_YOU_SETTING = "setup.results_about_you";
const RESULTS_ABOUT_YOU_URL = "https://myactivity.google.com/results-about-you";

type Kind = (typeof webJob.$inferSelect)["kind"];

export interface DiscoverJob {
  id: string;
  kind: "discover";
  personId: string;
  issuedAt: string;
  leaseExpiresAt: string;
  /** What you may type into a search engine. */
  search: { names: string[]; cities: string[]; queries: string[] };
  /** For judging whether a page is this person. Never type these anywhere. */
  match: { age?: number; pastCities: string[]; relatives: string[] };
  maxHits: number;
  playbook: string;
  report: string;
}

export interface WatchJob {
  id: string;
  kind: "watch";
  issuedAt: string;
  leaseExpiresAt: string;
  sources: string[];
  /** Domains the catalog covers or the household already heard about. Don't report these. */
  known: string[];
  maxBrokers: number;
  playbook: string;
  report: string;
}

export interface WatchReport {
  result: ScanReport["result"];
  brokers?: { name: string; domain: string }[];
}

export interface WebCandidate {
  kind: Kind;
  personId: string | null;
  neverRun: boolean;
}

/** Discover jobs per active person, and one watch for the household, when their interval has passed. */
export function dueWebJobs(ctx: Context, opts: { personId?: string }, now: Date): WebCandidate[] {
  const runs = ctx.db
    .select({
      kind: webJob.kind,
      p: webJob.personId,
      answered: sql<
        string | null
      >`max(case when ${webJob.result} in ('found', 'not_found') then ${webJob.finishedAt} end)`,
      attempted: sql<string | null>`max(${webJob.finishedAt})`,
      leased: sql<number>`max(case when ${webJob.finishedAt} is null and ${webJob.startedAt} > ${leaseCutoff(now)} then 1 else 0 end)`,
    })
    .from(webJob)
    .groupBy(webJob.kind, webJob.personId)
    .all();
  const byKey = new Map(runs.map((r) => [`${r.kind}|${r.p ?? ""}`, r]));
  const retryCutoff = now.getTime() - RETRY_AFTER_HOURS * HOUR;
  const due = (kind: Kind, personId: string | null, days: number): WebCandidate | null => {
    const r = byKey.get(`${kind}|${personId ?? ""}`);
    if (r?.leased) return null;
    // Blocked or failed runs are retried after RETRY_AFTER_HOURS, like scans.
    if (r?.attempted && r.attempted !== r.answered && new Date(r.attempted).getTime() > retryCutoff) return null;
    if (r?.answered && new Date(r.answered).getTime() + days * DAY > now.getTime()) return null;
    return { kind, personId, neverRun: !r?.attempted };
  };

  const out: WebCandidate[] = [];
  for (const p of searchablePeople(ctx, opts.personId).ready) {
    const c = due("discover", p.id, resolveSetting(ctx, "frequency.web_search_days", p.id));
    if (c) out.push(c);
  }
  // The watch isn't about anyone, so a run for one person doesn't pick it up.
  if (!opts.personId && searchablePeople(ctx).ready.length) {
    const c = due("watch", null, resolveSetting(ctx, "frequency.new_broker_watch_days"));
    if (c) out.push(c);
  }
  return out.sort((a, b) => Number(b.neverRun) - Number(a.neverRun));
}

export function issueWebJob(ctx: Context, c: WebCandidate, now: Date): DiscoverJob | WatchJob {
  const id = newId(c.kind === "discover" ? "dsc" : "wch");
  const base = {
    id,
    issuedAt: now.toISOString(),
    leaseExpiresAt: leaseExpiry(now),
    report: `pd report ${id} --input <file>`,
  };
  let job: DiscoverJob | WatchJob;
  let handedOut: Record<string, unknown>;
  if (c.kind === "discover") {
    const ids = identifiersFor(ctx, c.personId!);
    const { names, cities } = searchTerms(ids);
    const queries = names
      .flatMap((n) => (cities.length ? cities.map((city) => `"${n}" "${city}"`) : [`"${n}"`]))
      .slice(0, MAX_QUERIES);
    job = {
      ...base,
      kind: "discover",
      personId: c.personId!,
      search: { names, cities, queries },
      match: matchHints(ids, now),
      maxHits: MAX_WEB_HITS,
      playbook: "agents/skills/discover.md",
    };
    handedOut = {
      names: names.length,
      cities: cities.length,
      age: job.match.age !== undefined,
      relatives: job.match.relatives.length,
    };
  } else {
    job = {
      ...base,
      kind: "watch",
      sources: WATCH_SOURCES,
      known: [...knownDomains(ctx)].sort(),
      maxBrokers: MAX_WATCH_BROKERS,
      playbook: "agents/skills/watch.md",
    };
    handedOut = { known: job.known.length };
  }
  ctx.db.transaction((tx) => {
    tx.insert(webJob)
      .values({ id, kind: c.kind, personId: c.personId, startedAt: base.issuedAt, agent: ctx.actor })
      .run();
    audit(tx, ctx.actor, "job.issue", "web_job", id, { kind: c.kind, personId: c.personId, handedOut });
  });
  return job;
}

/** The job, if it can still be reported: not finished, and not handed out again after its lease ran out. */
function openJob(ctx: Context, jobId: string, kind: Kind) {
  const job = ctx.db.select().from(webJob).where(eq(webJob.id, jobId)).get();
  if (!job || job.kind !== kind) throw new PdError("unknown_job", `No job ${jobId}.`);
  if (job.finishedAt) throw new PdError("already_reported", `Job ${jobId} was already reported.`);
  const reissued = ctx.db
    .select({ id: webJob.id })
    .from(webJob)
    .where(
      and(
        eq(webJob.kind, kind),
        job.personId ? eq(webJob.personId, job.personId) : isNull(webJob.personId),
        gt(webJob.startedAt, job.startedAt),
      ),
    )
    .get();
  if (reissued) throw new PdError("lease_expired", `Job ${jobId} expired and was handed out again as ${reissued.id}.`);
  return job;
}

const LABEL = "(?!-)[a-z0-9-]{1,63}(?<!-)";
/** A public host name: labels and a top-level domain of letters. No IP addresses or single-label names. */
const DOMAIN = new RegExp(`^${LABEL}(\\.${LABEL})*\\.[a-z]{2,63}$`);
/** Country-code second levels, as in co.uk or com.au: the site's own name is one label further left. */
const SECOND_LEVELS = new Set(["co", "com", "org", "net", "gov", "edu", "ac", "ne", "or", "go"]);

/**
 * The site a host belongs to, without subdomains: example.com for
 * people.example.com, and blogspot.com for jane-doe.blogspot.com. Subdomains
 * can carry a name, and this value is stored unsealed. Null for hosts that
 * aren't public names (IP addresses, localhost).
 */
export function siteOf(host: string): string | null {
  const h = host.toLowerCase().replace(/^www\./, "");
  if (!DOMAIN.test(h)) return null;
  const labels = h.split(".");
  const keep = labels.length >= 3 && labels.at(-1)!.length === 2 && SECOND_LEVELS.has(labels.at(-2)!) ? 3 : 2;
  return labels.slice(-keep).join(".");
}

/** Slug for a site outside the catalog. The prefix keeps it apart from catalog slugs; the hash keeps a-b.com and a.b-c.com apart. */
const offCatalogSlug = (site: string) =>
  `site-${site.replace(/[^a-z0-9]+/g, "-")}-${createHash("sha256").update(site).digest("hex").slice(0, 6)}`;

/**
 * A web search's pages. Each page on a catalog broker is recorded like a scan's
 * listing; pages elsewhere get a placeholder broker row (kept out of the
 * catalog, so nothing scans or opts out there) and an off_catalog task.
 */
export function reportDiscover(ctx: Context, jobId: string, report: ScanReport, now: Date, opts: RunnerOptions = {}) {
  const job = openJob(ctx, jobId, "discover");
  const personId = job.personId!;
  const listings = checkFoundReport(report.result, report.listings, "listing", MAX_WEB_HITS);
  const brokers = ctx.db.select().from(broker).all();
  const catalog = brokers.filter((b) => b.inCatalog);
  const offCatalog = brokers.filter((b) => !b.inCatalog);

  type Hit = { l: PreparedListing; broker?: BrokerRow; site: string };
  const hits: Hit[] = [];
  /** Catalog brokers whose one opt-out covers everyone, so a page there needs nothing. */
  const ignored: string[] = [];
  /** Pages that aren't on a public site, like an IP address or a port. */
  let rejected = 0;
  const skippedEvidence: string[] = [];
  for (const l of prepareListings(ctx, personId, listings)) {
    const u = new URL(l.url);
    const site = u.port ? null : siteOf(u.hostname);
    // A page seen before stays with the broker it was recorded under (a catalog sync moves
    // pages off a placeholder once the catalog covers the site).
    const b = l.existing
      ? brokers.find((x) => x.slug === l.existing!.brokerSlug)
      : catalog.find((x) => onDomain(u.hostname, x.domain));
    if (!b && !site) rejected++;
    else if (b?.inCatalog && !entryOf(b).search) ignored.push(b.slug);
    else {
      hits.push({ l, broker: b ?? offCatalog.find((x) => x.domain === site), site: b?.domain ?? site! });
      continue;
    }
    if (l.evidence) skippedEvidence.push(l.evidence);
  }

  const stamp = now.toISOString();
  const outcome: { listings: { id: string; status: string; isNew: boolean; offCatalog: boolean }[]; tasks: string[] } =
    { listings: [], tasks: [] };
  const evidence = hits.flatMap((h) => (h.l.evidence ? [{ ownerId: h.l.id, source: h.l.evidence }] : []));
  return withEvidence(
    ctx,
    evidence,
    (stored) => {
      ctx.db.transaction((tx) => {
        tx.update(webJob).set({ finishedAt: stamp, result: report.result }).where(eq(webJob.id, jobId)).run();
        for (const h of hits) {
          const off = !h.broker?.inCatalog;
          let slug = h.broker?.slug;
          if (!slug) {
            slug = offCatalogSlug(h.site);
            tx.insert(broker)
              .values({
                slug,
                name: h.site,
                domain: h.site,
                category: "people_search",
                tier: 3,
                optOutMethod: "form",
                recheckDays: 30,
                catalogVersion: OFF_CATALOG_VERSION,
                inCatalog: false,
              })
              .onConflictDoNothing()
              .run();
          }
          const r = recordListing(
            ctx,
            tx,
            { personId, brokerSlug: slug, ...(off ? { offCatalog: { domain: h.site } } : {}) },
            h.l,
            stored,
            stamp,
          );
          outcome.listings.push({ ...r.listing, offCatalog: off });
          if (r.task) outcome.tasks.push(r.task);
        }
        audit(tx, ctx.actor, "job.report", "web_job", jobId, {
          kind: "discover",
          result: report.result,
          listings: outcome.listings,
          ignored: ignored.length,
          rejected,
          tasks: outcome.tasks.length,
        });
      });
      if (opts.filesDir) for (const f of skippedEvidence) removeIfInside(f, opts.filesDir);
      return {
        job: jobId,
        result: report.result,
        ...outcome,
        ...(ignored.length ? { ignored } : {}),
        ...(rejected ? { rejected } : {}),
      };
    },
    opts,
  );
}

/** Domains a watch shouldn't report: the catalog's, the brands its opt-outs cover, and earlier suggestions. */
function knownDomains(ctx: Context): Set<string> {
  const known = new Set(getSetting<string[]>(ctx.db, SUGGESTED) ?? []);
  for (const b of ctx.db.select().from(broker).where(eq(broker.inCatalog, true)).all()) {
    known.add(b.domain);
    for (const d of entryOf(b).covers ?? []) known.add(d);
  }
  return known;
}

/** New brokers become one notice for the household, and are remembered so it's said once. */
export function reportWatch(ctx: Context, jobId: string, report: WatchReport, now: Date) {
  openJob(ctx, jobId, "watch");
  const reported = checkFoundReport(report.result, report.brokers, "broker", MAX_WATCH_BROKERS).map((b) => {
    const domain = siteOf(String(b.domain ?? "").trim());
    if (!domain) throw new PdError("invalid_report", "Each broker's domain is a bare domain like example.com.");
    // Shown to people and agents: one plain line.
    const name = String(b.name ?? "")
      .replace(/\p{C}+/gu, " ")
      .trim()
      .slice(0, 80);
    if (!name) throw new PdError("invalid_report", "Each broker needs a name.");
    return { name, domain };
  });
  const known = knownDomains(ctx);
  const fresh = reported.filter(
    (b, i) => ![...known].some((k) => onDomain(b.domain, k)) && reported.findIndex((x) => x.domain === b.domain) === i,
  );
  const stamp = now.toISOString();
  let taskId: string | undefined;
  ctx.db.transaction((tx) => {
    tx.update(webJob).set({ finishedAt: stamp, result: report.result }).where(eq(webJob.id, jobId)).run();
    if (fresh.length) {
      setSetting(tx, SUGGESTED, [...(getSetting<string[]>(tx, SUGGESTED) ?? []), ...fresh.map((b) => b.domain)]);
      const list = fresh.map((b) => `${b.name} (${b.domain})`).join(", ");
      taskId = addTask(tx, stamp, {
        kind: "notice",
        notes: `${fresh.length === 1 ? "A data broker isn't" : `${fresh.length} data brokers aren't`} in the catalog yet: ${list}. Agents only work on catalog sites. To add one, write a file in brokers/ (see brokers/README.md); until then, the site's own opt-out can be used by hand.`,
      });
    }
    audit(tx, ctx.actor, "job.report", "web_job", jobId, {
      kind: "watch",
      result: report.result,
      reported: reported.length,
      new: fresh.map((b) => b.domain),
    });
  });
  return {
    job: jobId,
    result: report.result,
    newBrokers: fresh,
    alreadyKnown: reported.length - fresh.length,
    ...(taskId ? { task: taskId } : {}),
  };
}

/**
 * One-time setup tasks for each active person. For now that's Google's
 * "Results about you", which watches Google Search for their contact details
 * and emails them, from their own Google account, which no agent can sign in to.
 */
export function queueSetupReminders(ctx: Context, now: Date) {
  const stamp = now.toISOString();
  for (const p of searchablePeople(ctx).ready) {
    if (getSetting(ctx.db, RESULTS_ABOUT_YOU_SETTING, p.id)) continue;
    ctx.db.transaction((tx) => {
      const id = addTask(tx, stamp, {
        kind: "setup",
        personId: p.id,
        notes: `Turn on Google's "Results about you" (free): sign in to this person's Google account at ${RESULTS_ABOUT_YOU_URL}, add their name, addresses, phone numbers and email, and turn on alerts. Google then emails them when a search result shows their contact details, and they can ask Google to remove it from there. Answer done once it's on, or skip.`,
      });
      setSetting(tx, RESULTS_ABOUT_YOU_SETTING, id, p.id);
    });
  }
}
