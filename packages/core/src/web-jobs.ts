import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { audit } from "./audit";
import { autopilotOn } from "./autopilot";
import { requestDraftTx } from "./catalog/manage";
import { ensureOutsideSite, LOCAL_DRAFT_VERSION, OFF_CATALOG_VERSION } from "./catalog/sync";
import { isCompany } from "./companies";
import type { Context } from "./context";
import { broker, listing, webJob } from "./db/schema";
import { answerDraft, checkDraft, type DraftReport, saveDraft } from "./drafts";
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
  siteOf,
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
 * - draft: work out how to opt out of a site a web search found outside the
 *   catalog, for a person to approve (see drafts.ts).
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
export const DROP_SETTING = "setup.ca_drop";
const DROP_URL = "https://privacy.ca.gov/drop/";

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

export interface DraftJob {
  id: string;
  kind: "draft";
  issuedAt: string;
  leaseExpiresAt: string;
  /** The site to read. No one's personal details: this job is about the site, not a person. */
  site: { slug: string; domain: string };
  playbook: string;
  report: string;
}

/** A site that answered "no opt-out found" is looked at again after this long. */
const DRAFT_RETRY_DAYS = 90;

export interface WatchReport {
  result: ScanReport["result"];
  brokers?: { name: string; domain: string }[];
}

export interface WebCandidate {
  kind: Kind;
  personId: string | null;
  /** draft only. */
  site?: { slug: string; domain: string };
  neverRun: boolean;
}

/** Discover jobs per active person, and one watch for the household, when their interval has passed. */
export function dueWebJobs(ctx: Context, opts: { personId?: string }, now: Date): WebCandidate[] {
  const runs = ctx.db
    .select({
      kind: webJob.kind,
      p: webJob.personId,
      b: webJob.brokerSlug,
      answered: sql<
        string | null
      >`max(case when ${webJob.result} in ('found', 'not_found') then ${webJob.finishedAt} end)`,
      attempted: sql<string | null>`max(${webJob.finishedAt})`,
      leased: sql<number>`max(case when ${webJob.finishedAt} is null and ${webJob.startedAt} > ${leaseCutoff(now)} then 1 else 0 end)`,
    })
    .from(webJob)
    .groupBy(webJob.kind, webJob.personId, webJob.brokerSlug)
    .all();
  const byKey = new Map(runs.map((r) => [`${r.kind}|${r.p ?? r.b ?? ""}`, r]));
  const retryCutoff = now.getTime() - RETRY_AFTER_HOURS * HOUR;
  const due = (kind: Kind, personId: string | null, days: number, site?: WebCandidate["site"]): WebCandidate | null => {
    const r = byKey.get(`${kind}|${personId ?? site?.slug ?? ""}`);
    if (r?.leased) return null;
    // Blocked or failed runs are retried after RETRY_AFTER_HOURS, like scans.
    if (r?.attempted && r.attempted !== r.answered && new Date(r.attempted).getTime() > retryCutoff) return null;
    if (r?.answered && new Date(r.answered).getTime() + days * DAY > now.getTime()) return null;
    return { kind, personId, ...(site ? { site } : {}), neverRun: !r?.attempted };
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
  // Sites outside the catalog where someone has an open listing, and no draft yet, and
  // sites a person asked an agent to draft.
  if (!opts.personId) {
    const found = ctx.db
      .selectDistinct({ slug: broker.slug, domain: broker.domain })
      .from(broker)
      .innerJoin(listing, eq(listing.brokerSlug, broker.slug))
      .where(
        and(
          eq(broker.catalogVersion, OFF_CATALOG_VERSION),
          isNull(broker.draftStatus),
          eq(listing.status, "needs_human"),
        ),
      )
      .all();
    const asked = ctx.db
      .select({ slug: broker.slug, domain: broker.domain })
      .from(broker)
      .where(and(eq(broker.catalogVersion, OFF_CATALOG_VERSION), eq(broker.draftStatus, "requested")))
      .all();
    // A person asking is a reason to try again now, whatever an earlier draft found.
    for (const [sites, days] of [
      [asked, 0],
      [found, DRAFT_RETRY_DAYS],
    ] as const) {
      for (const site of sites) {
        const c = due("draft", null, days, site);
        if (c) out.push(c);
      }
    }
  }
  return out.sort((a, b) => Number(b.neverRun) - Number(a.neverRun));
}

export function issueWebJob(ctx: Context, c: WebCandidate, now: Date): DiscoverJob | WatchJob | DraftJob {
  const id = newId(c.kind === "discover" ? "dsc" : c.kind === "watch" ? "wch" : "drf");
  const base = {
    id,
    issuedAt: now.toISOString(),
    leaseExpiresAt: leaseExpiry(now),
    report: `pd report ${id} --input <file>`,
  };
  let job: DiscoverJob | WatchJob | DraftJob;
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
  } else if (c.kind === "draft") {
    job = { ...base, kind: "draft", site: c.site!, playbook: "agents/skills/draft.md" };
    handedOut = { site: c.site!.slug };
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
      .values({
        id,
        kind: c.kind,
        personId: c.personId,
        brokerSlug: c.site?.slug ?? null,
        startedAt: base.issuedAt,
        agent: ctx.actor,
      })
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
        job.brokerSlug ? eq(webJob.brokerSlug, job.brokerSlug) : isNull(webJob.brokerSlug),
        gt(webJob.startedAt, job.startedAt),
      ),
    )
    .get();
  if (reissued) throw new PdError("lease_expired", `Job ${jobId} expired and was handed out again as ${reissued.id}.`);
  return job;
}

export { siteOf } from "./job-common";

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
  // Companies that only get letters aren't sites with an opt-out worked out, so a page there starts a draft like any other.
  const offCatalog = brokers.filter((b) => !b.inCatalog && !isCompany(b));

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
    // A drafted site without a search is opted out per listing, so its pages still count.
    else if (b?.inCatalog && b.catalogVersion !== LOCAL_DRAFT_VERSION && !entryOf(b).search) ignored.push(b.slug);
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
          const slug = h.broker?.slug ?? ensureOutsideSite(tx, h.site);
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

/** An agent's draft of a site's opt-out. Saved for a person to approve; agents don't use it until then. */
export function reportDraft(ctx: Context, jobId: string, report: DraftReport, now: Date) {
  const job = openJob(ctx, jobId, "draft");
  checkFoundReport(report.result, report.entry ? [report.entry] : undefined, "entry", 1);
  const site = ctx.db.select().from(broker).where(eq(broker.slug, job.brokerSlug!)).get();
  if (!site) throw new PdError("unknown_job", `No job ${jobId}.`);
  const entry = report.result === "found" ? checkDraft(site, report.entry) : null;
  const stamp = now.toISOString();
  let task: string | undefined;
  ctx.db.transaction((tx) => {
    tx.update(webJob).set({ finishedAt: stamp, result: report.result }).where(eq(webJob.id, jobId)).run();
    // Someone may have answered an earlier draft, or the catalog taken the site over, meanwhile.
    const current = tx.select().from(broker).where(eq(broker.slug, site.slug)).get();
    const open =
      current?.catalogVersion === OFF_CATALOG_VERSION && (!current.draftStatus || current.draftStatus === "requested");
    if (entry && open) {
      task = saveDraft(tx, site.slug, entry, stamp);
      // checkDraft only lets through pages and addresses on the site itself, so it's used at once.
      if (autopilotOn(ctx)) answerDraft(tx, site.slug, true, stamp);
    } else if (open && current.draftStatus === "requested" && report.result === "not_found") {
      // The person asked for this one, so they hear that there was nothing to draft.
      tx.update(broker).set({ draftStatus: null, updatedAt: stamp }).where(eq(broker.slug, site.slug)).run();
      task = addTask(tx, stamp, {
        kind: "notice",
        brokerSlug: site.slug,
        notes: `An agent found no opt-out form or address on ${site.domain} it could use. If you know how to opt out there, add it yourself under Settings > Broker catalog.`,
      });
    }
    audit(tx, ctx.actor, "job.report", "web_job", jobId, { kind: "draft", site: site.slug, result: report.result });
  });
  return { job: jobId, result: report.result, ...(task ? { task } : {}) };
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
  const tasks: string[] = [];
  ctx.db.transaction((tx) => {
    tx.update(webJob).set({ finishedAt: stamp, result: report.result }).where(eq(webJob.id, jobId)).run();
    if (fresh.length) {
      setSetting(tx, SUGGESTED, [...(getSetting<string[]>(tx, SUGGESTED) ?? []), ...fresh.map((b) => b.domain)]);
      // Each one becomes a site outside the catalog (a web search may already have found one)
      // and a question: ask an agent to draft its entry, write it in the dashboard, or skip it.
      for (const b of fresh) {
        const slug = ensureOutsideSite(tx, b.domain, b.name);
        if (autopilotOn(ctx)) requestDraftTx(tx, slug, stamp);
        tasks.push(
          addTask(tx, stamp, {
            kind: "new_broker",
            brokerSlug: slug,
            notes: `${b.name} (${b.domain}) is a data broker the catalog doesn't have yet, so agents don't search or opt out there. Answer Draft and an agent reads the site's own opt-out and writes its entry for you to check, or add it yourself under Settings > Broker catalog.`,
          }),
        );
      }
    }
    audit(tx, ctx.actor, "job.report", "web_job", jobId, {
      kind: "watch",
      result: report.result,
      reported: reported.length,
      new: fresh.map((b) => b.domain),
      tasks: tasks.length,
    });
  });
  return {
    job: jobId,
    result: report.result,
    newBrokers: fresh,
    alreadyKnown: reported.length - fresh.length,
    ...(tasks.length ? { tasks } : {}),
  };
}

/**
 * One-time setup steps a person does from their own accounts, which no agent
 * can sign in to. Each is asked once per person; the setting remembers the task.
 */
const SETUP_STEPS: { setting: string; appliesTo: (p: { jurisdiction: string }) => boolean; notes: string }[] = [
  {
    setting: RESULTS_ABOUT_YOU_SETTING,
    appliesTo: () => true,
    notes: `Turn on Google's "Results about you" (free): sign in to this person's Google account at ${RESULTS_ABOUT_YOU_URL}, add their name, addresses, phone numbers and email, and turn on alerts. Google then emails them when a search result shows their contact details, and they can ask Google to remove it from there. Answer done once it's on, or skip.`,
  },
  {
    setting: DROP_SETTING,
    appliesTo: (p) => p.jurisdiction === "CA",
    notes: `File a California DROP request (free, run by the state; registered brokers have had to act on it since August 1, 2026): start at ${DROP_URL}. It checks California residency with the state's Identity Gateway or Login.gov, then asks for name, date of birth and ZIP code. Add every other name, email and phone number too, since brokers match exact values. One request reaches every data broker registered in California; they must delete the data and check again every 45 days, and it stays on until cancelled. Save the 8-digit DROP ID to check its status, and update the request when an email, phone or car changes. A family member may file it with the person's permission. Answer done once it's filed, or skip.`,
  },
];

export function queueSetupReminders(ctx: Context, now: Date) {
  // While switched on, one-time steps are a list to look at (once-steps.ts), never something asked.
  if (autopilotOn(ctx)) return;
  const stamp = now.toISOString();
  for (const p of searchablePeople(ctx).ready) {
    for (const step of SETUP_STEPS) {
      if (!step.appliesTo(p) || getSetting(ctx.db, step.setting, p.id)) continue;
      ctx.db.transaction((tx) => {
        const id = addTask(tx, stamp, { kind: "setup", personId: p.id, notes: step.notes });
        setSetting(tx, step.setting, id, p.id);
      });
    }
  }
}
