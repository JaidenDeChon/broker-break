import { and, eq, gt, isNotNull, isNull, or, sql } from "drizzle-orm";
import { audit } from "./audit";
import { autopilotState } from "./autopilot";
import {
  blockedBotCheck,
  blockedCaptcha,
  blockedTask,
  type CaptchaReport,
  type CheckedCaptcha,
  captchaEvidence,
  isStale,
  refreshBlockedTask,
} from "./captcha";
import { type BrokerEntry, coversJurisdiction } from "./catalog/schema";
import { noteSiteVisit } from "./connection-block";
import type { Context } from "./context";
import type { Tx } from "./db";
import { type BotCheck, broker, type ListingStatus, listing, removalRequest, scan, task } from "./db/schema";
import { PdError } from "./errors";
import { removeEvidence } from "./evidence";
import { newId } from "./ids";
import {
  AUTO_DECISION,
  AUTO_MATCH_CONFIDENCE,
  addTask,
  autoRecord,
  type BrokerRow,
  childrenOf,
  DAY,
  entryOf,
  fillTemplate,
  HOUR,
  identifiersFor,
  leaseCutoff,
  leaseExpiry,
  matchHints,
  normalizeListingUrl,
  onDomain,
  parentSlugs,
  RETRY_AFTER_HOURS,
  type RunnerOptions,
  searchablePeople,
  searchTerms,
  setListingStatus,
  slug,
  splitCity,
  splitName,
  withEvidence,
} from "./job-common";
import { assertTransition } from "./listing-status";
import { resolveSetting } from "./settings-keys";
import { parentCovers } from "./task-sweep";

/**
 * Scan jobs: sweeps look for listings, rechecks visit submitted listings to
 * see whether they're gone, and spot checks re-search a parent company's
 * brands after its opt-out went through.
 */

export { AUTO_MATCH_CONFIDENCE };
/** After this many opt-outs that didn't stick, a listing is marked failed. */
export const MAX_OPT_OUT_ATTEMPTS = 3;
/** Brands re-searched after a parent company's opt-out is confirmed. */
export const SPOT_CHECKS_PER_PARENT = 2;
const MAX_SEARCH_URLS = 8;
const CLOSED: ListingStatus[] = ["removed", "dismissed", "failed"];
const IN_FLIGHT: ListingStatus[] = ["submitted", "awaiting_confirmation"];

export interface ScanJob {
  id: string;
  kind: "scan";
  /** sweep: look for listings. recheck: see whether submitted listings are gone. spot_check: a sweep after a parent company's opt-out. */
  purpose: "sweep" | "recheck" | "spot_check";
  personId: string;
  issuedAt: string;
  leaseExpiresAt: string;
  broker: {
    slug: string;
    name: string;
    domain: string;
    parent?: string;
    search?: NonNullable<BrokerEntry["search"]>;
    notes?: string;
  };
  /** Only the values this broker's search uses. */
  search: { names: string[]; cities: string[]; phones?: string[]; emails?: string[]; urls: string[] };
  /** Rechecks only: the listings an opt-out was filed for. Visit each one. */
  recheck?: { urls: string[] };
  /** For judging whether a result is this person. Never type these into a site. */
  match: { age?: number; pastCities: string[]; relatives: string[] };
  playbook: string;
  report: string;
}

export interface ScanCandidate {
  kind: "scan";
  purpose: ScanJob["purpose"];
  personId: string;
  broker: BrokerRow;
  neverScanned: boolean;
  isParent: boolean;
}

/**
 * Opt-outs waiting for their recheck: no outcome yet, a recheck date set, and
 * the listing still waiting on the broker. Requests whose listing moved on
 * (needs a person, failed, dismissed) are never rechecked, so they're left out.
 */
export function pendingRechecks(ctx: Context, where?: { personId: string; brokerSlug: string }) {
  return ctx.db
    .select({ request: removalRequest, listing })
    .from(removalRequest)
    .innerJoin(listing, eq(listing.id, removalRequest.listingId))
    .where(
      and(
        isNull(removalRequest.outcome),
        isNotNull(removalRequest.dueBy),
        where ? eq(removalRequest.personId, where.personId) : undefined,
        where ? eq(removalRequest.brokerSlug, where.brokerSlug) : undefined,
      ),
    )
    .all()
    .filter((r) => IN_FLIGHT.includes(r.listing.status));
}

/** Pending rechecks whose date has passed. */
export function dueRechecks(ctx: Context, now: Date, where?: { personId: string; brokerSlug: string }) {
  const at = now.toISOString();
  return pendingRechecks(ctx, where).filter((r) => r.request.dueBy! <= at);
}

/** When each person-broker pair last got an answer (found or not found), and when it was last tried at all. */
function lastSearches(ctx: Context) {
  const answered = new Map<string, string>();
  const attempted = new Map<string, string>();
  for (const r of ctx.db
    .select({
      p: scan.personId,
      b: scan.brokerSlug,
      answered: sql<string | null>`max(case when ${scan.result} in ('found', 'not_found') then ${scan.finishedAt} end)`,
      attempted: sql<string | null>`max(${scan.finishedAt})`,
    })
    .from(scan)
    .groupBy(scan.personId, scan.brokerSlug)
    .all()) {
    if (r.answered) answered.set(`${r.p}|${r.b}`, r.answered);
    if (r.attempted) attempted.set(`${r.p}|${r.b}`, r.attempted);
  }
  return { answered, attempted };
}

/** Brokers without a public search get opt-outs only; they're never swept. */
const sweepable = (entry: BrokerEntry) => Boolean(entry.search && !entry.search.requires_account);

/**
 * Of every person-broker pair a sweep would cover, how many got an answer
 * within that person's sweep interval. For the dashboard; counts only.
 */
export function sweepCoverage(ctx: Context, now: Date) {
  const people = searchablePeople(ctx).ready;
  const brokers = ctx.db.select().from(broker).where(eq(broker.inCatalog, true)).all();
  const { answered } = lastSearches(ctx);
  let possible = 0;
  let current = 0;
  for (const p of people) {
    const since = new Date(now.getTime() - resolveSetting(ctx, "frequency.full_sweep_days", p.id) * DAY).toISOString();
    for (const b of brokers) {
      const entry = entryOf(b);
      if (!coversJurisdiction(entry, p.jurisdiction) || !sweepable(entry)) continue;
      possible++;
      if ((answered.get(`${p.id}|${b.slug}`) ?? "") >= since) current++;
    }
  }
  return { current, possible };
}

export function dueScans(ctx: Context, opts: { personId?: string }, now: Date): ScanCandidate[] {
  const people = searchablePeople(ctx, opts.personId).ready;
  const brokers = ctx.db.select().from(broker).where(eq(broker.inCatalog, true)).all();
  const parents = parentSlugs(brokers);
  const bySlug = new Map(brokers.map((b) => [b.slug, b]));

  // Only searches that got an answer count toward the interval. Blocked or failed
  // ones are retried after RETRY_AFTER_HOURS.
  const { answered: lastAnswered, attempted: lastAttempt } = lastSearches(ctx);
  const leased = new Set(
    ctx.db
      .select({ p: scan.personId, b: scan.brokerSlug })
      .from(scan)
      .where(and(isNull(scan.finishedAt), gt(scan.startedAt, leaseCutoff(now))))
      .all()
      .map((r) => `${r.p}|${r.b}`),
  );
  const openListings = new Set(
    ctx.db
      .select({ p: listing.personId, b: listing.brokerSlug, status: listing.status })
      .from(listing)
      .all()
      .filter((l) => !CLOSED.includes(l.status))
      .map((l) => `${l.p}|${l.b}`),
  );
  const rechecks = new Set(dueRechecks(ctx, now).map((r) => `${r.request.personId}|${r.request.brokerSlug}`));
  // Brands to spot-check: the first few children of a parent whose opt-out was confirmed.
  const parentRemovedAt = new Map<string, string>();
  for (const r of ctx.db
    .select({
      p: removalRequest.personId,
      b: removalRequest.brokerSlug,
      at: sql<string>`max(${removalRequest.outcomeAt})`,
    })
    .from(removalRequest)
    .where(eq(removalRequest.outcome, "removed"))
    .groupBy(removalRequest.personId, removalRequest.brokerSlug)
    .all()) {
    const parent = bySlug.get(r.b);
    for (const child of parent ? childrenOf(brokers, parent).slice(0, SPOT_CHECKS_PER_PARENT) : []) {
      parentRemovedAt.set(`${r.p}|${child.slug}`, r.at);
    }
  }
  const retryCutoff = now.getTime() - RETRY_AFTER_HOURS * HOUR;
  // Blocked under an older pipeline: tried again now, without waiting out the retry delay.
  const staleBlocks = new Set(
    ctx.db
      .select({ p: task.personId, b: task.brokerSlug, pipeline: task.pipeline, retrySoon: task.retrySoon })
      .from(task)
      .where(and(eq(task.kind, "search"), isNull(task.doneAt)))
      .all()
      // Or a person just used the agent's browser there (and may have passed its check).
      .filter((t) => isStale(t) || t.retrySoon)
      .map((t) => `${t.p}|${t.b}`),
  );

  const out: ScanCandidate[] = [];
  for (const p of people) {
    const known = resolveSetting(ctx, "frequency.known_listing_days", p.id);
    const sweep = resolveSetting(ctx, "frequency.full_sweep_days", p.id);
    for (const b of brokers) {
      const entry = entryOf(b);
      if (!coversJurisdiction(entry, p.jurisdiction)) continue;
      const key = `${p.id}|${b.slug}`;
      if (leased.has(key)) continue;
      const answered = lastAnswered.get(key);
      const attempted = lastAttempt.get(key);
      const waiting = attempted && attempted !== answered && new Date(attempted).getTime() > retryCutoff;
      if (waiting && !staleBlocks.has(key)) continue;
      const base = { kind: "scan" as const, personId: p.id, broker: b, isParent: parents.has(b.slug) };
      if (rechecks.has(key) && !entry.search?.requires_account) {
        out.push({ ...base, purpose: "recheck", neverScanned: false });
        continue;
      }
      if (!sweepable(entry)) continue;
      if (staleBlocks.has(key)) {
        out.push({ ...base, purpose: "sweep", neverScanned: !answered });
        continue;
      }
      const removedParentAt = parentRemovedAt.get(key);
      if (removedParentAt && (!answered || answered < removedParentAt)) {
        out.push({ ...base, purpose: "spot_check", neverScanned: !attempted });
        continue;
      }
      const days = openListings.has(key) ? known : sweep;
      if (answered && new Date(answered).getTime() + days * DAY > now.getTime()) continue;
      out.push({ ...base, purpose: "sweep", neverScanned: !attempted });
    }
  }
  // Rechecks first (they close the loop), then never-scanned, then parent companies, then tier.
  return out.sort(
    (a, b) =>
      Number(b.purpose === "recheck") - Number(a.purpose === "recheck") ||
      Number(b.neverScanned) - Number(a.neverScanned) ||
      Number(b.isParent) - Number(a.isParent) ||
      a.broker.tier - b.broker.tier ||
      a.broker.slug.localeCompare(b.broker.slug) ||
      a.personId.localeCompare(b.personId),
  );
}

/**
 * A broker's search pages for one person: every name with every city (or the name alone),
 * filled into the catalog's search URL. Empty when the broker has no search URL.
 */
export function searchUrlsFor(
  entry: BrokerEntry,
  terms: { names: string[]; cities: string[]; phones?: string[]; emails?: string[] },
): string[] {
  const urls: string[] = [];
  if (!entry.search) return urls;
  const { names, cities } = terms;
  const nameCombos = names.flatMap((n) => (cities.length ? cities.map((c) => [n, c] as const) : [[n, ""] as const]));
  for (const [n, c] of nameCombos) {
    const { first, middle, last } = splitName(n);
    const { city, state } = splitCity(c);
    const url = fillTemplate(entry.search.url, {
      first,
      middle,
      last,
      full_name: n,
      name_slug: slug(n),
      city,
      city_slug: c ? slug(`${city} ${state}`) : "",
      state,
      phone: terms.phones?.[0]?.replace(/^\+1/, "") ?? "",
      email: terms.emails?.[0] ?? "",
    });
    if (url && !urls.includes(url)) urls.push(url);
    if (urls.length >= MAX_SEARCH_URLS) break;
  }
  return urls;
}

/** What a broker's search may use for a person: names and cities, plus phones and emails where it searches by them. */
export function searchInputs(ctx: Context, personId: string, entry: BrokerEntry) {
  const ids = identifiersFor(ctx, personId);
  const { names, cities } = searchTerms(ids);
  const by = new Set(entry.search?.by ?? []);
  const phones = by.has("phone") ? ids.filter((i) => i.kind === "phone").map((i) => i.value) : undefined;
  const emails = by.has("email") ? ids.filter((i) => i.kind === "email").map((i) => i.value) : undefined;
  return { ids, names, cities, phones, emails };
}

export function buildScanJob(ctx: Context, c: ScanCandidate, id: string, now: Date): ScanJob {
  const entry = entryOf(c.broker);
  const { ids, names, cities, phones, emails } = searchInputs(ctx, c.personId, entry);
  const urls = searchUrlsFor(entry, { names, cities, phones, emails });
  const recheck =
    c.purpose === "recheck"
      ? {
          urls: dueRechecks(ctx, now, { personId: c.personId, brokerSlug: c.broker.slug }).map((r) =>
            ctx.vault.open(r.listing.urlSealed, "listing.url"),
          ),
        }
      : undefined;

  return {
    id,
    kind: "scan",
    purpose: c.purpose,
    personId: c.personId,
    issuedAt: now.toISOString(),
    leaseExpiresAt: leaseExpiry(now),
    broker: {
      slug: c.broker.slug,
      name: c.broker.name,
      domain: c.broker.domain,
      ...(c.broker.parentSlug ? { parent: c.broker.parentSlug } : {}),
      ...(entry.search ? { search: entry.search } : {}),
      ...(entry.notes ? { notes: entry.notes } : {}),
    },
    search: { names, cities, ...(phones ? { phones } : {}), ...(emails ? { emails } : {}), urls },
    ...(recheck ? { recheck } : {}),
    match: matchHints(ids, now),
    playbook: c.purpose === "recheck" ? "agents/skills/recheck.md" : "agents/skills/scan.md",
    report: `pd report ${id} --input <file>`,
  };
}

export function issueScan(ctx: Context, c: ScanCandidate, now: Date): ScanJob {
  const id = newId("scn");
  const job = buildScanJob(ctx, c, id, now);
  ctx.db.transaction((tx) => {
    tx.insert(scan)
      .values({
        id,
        personId: c.personId,
        brokerSlug: c.broker.slug,
        startedAt: now.toISOString(),
        agent: ctx.actor,
        purpose: c.purpose === "recheck" ? "recheck" : "sweep",
      })
      .run();
    audit(tx, ctx.actor, "job.issue", "scan", id, {
      personId: c.personId,
      broker: c.broker.slug,
      purpose: c.purpose,
      handedOut: {
        names: job.search.names.length,
        cities: job.search.cities.length,
        phones: job.search.phones?.length ?? 0,
        emails: job.search.emails?.length ?? 0,
        age: job.match.age !== undefined,
        relatives: job.match.relatives.length,
        recheckUrls: job.recheck?.urls.length ?? 0,
      },
    });
  });
  return job;
}

/* Reports ------------------------------------------------------------------- */

export const SCAN_REPORT_RESULTS = ["found", "not_found", "blocked", "error"] as const;

export interface ReportedListing {
  url: string;
  /** Kinds of identifiers that matched, like ["name", "city", "age"]. Never the values. */
  matched: string[];
  /** 0 to 100: how sure the agent is that this is the person. */
  confidence: number;
  /** Path to a screenshot or HTML snapshot; stored encrypted. */
  evidence?: string;
}

export interface ScanReport {
  result: (typeof SCAN_REPORT_RESULTS)[number];
  listings?: ReportedListing[];
  /** With blocked: a CAPTCHA the agent couldn't pass. */
  captcha?: CaptchaReport;
  /** With blocked: whose bot check it was, and what kind. */
  botCheck?: BotCheck;
}

/**
 * Checks a scan-style report: result is one of SCAN_REPORT_RESULTS, and only
 * "found" carries items (at least one, at most `max`). Returns the items.
 */
export function checkFoundReport<T>(result: string, items: T[] | undefined, what: string, max = Infinity): T[] {
  if (!(SCAN_REPORT_RESULTS as readonly string[]).includes(result)) {
    throw new PdError("invalid_report", `result must be one of ${SCAN_REPORT_RESULTS.join(", ")}.`);
  }
  const list = items ?? [];
  if (result === "found" && list.length === 0) {
    throw new PdError("invalid_report", `A "found" report needs at least one ${what}.`);
  }
  if (result !== "found" && list.length > 0) {
    throw new PdError("invalid_report", `Only a "found" report can include ${what}s.`);
  }
  if (list.length > max) throw new PdError("invalid_report", `Report at most ${max} ${what}s.`);
  return list;
}

/** Signals an agent may name in `matched`. Free text could carry personal values, so nothing else is accepted. */
export const MATCH_SIGNALS = ["name", "alias", "age", "city", "address", "phone", "email", "relative"] as const;

export type PreparedListing = ReturnType<typeof prepareListings>[number];

/**
 * Checks reported listings and finds the ones already recorded for this person.
 * The same page reported twice (www. or a trailing slash apart) is kept once,
 * with the higher confidence and every signal that matched.
 */
export function prepareListings(ctx: Context, personId: string, listings: ReportedListing[]) {
  const checked = listings.map((l) => {
    if (!Number.isFinite(l.confidence) || l.confidence < 0 || l.confidence > 100) {
      throw new PdError("invalid_report", "confidence must be 0 to 100.");
    }
    const bad = l.matched.find((m) => !(MATCH_SIGNALS as readonly string[]).includes(m));
    if (bad !== undefined) {
      throw new PdError("invalid_report", `matched lists signal kinds only: ${MATCH_SIGNALS.join(", ")}.`);
    }
    const url = normalizeListingUrl(l.url);
    const urlHash = ctx.vault.hash(url, `listing.url:${personId}`);
    const existing = ctx.db
      .select()
      .from(listing)
      .where(and(eq(listing.personId, personId), eq(listing.urlHash, urlHash)))
      .get();
    return { ...l, matched: [...new Set(l.matched)], url, urlHash, existing, id: existing?.id ?? newId("lst") };
  });
  const byHash = new Map<string, (typeof checked)[number]>();
  for (const l of checked) {
    const seen = byHash.get(l.urlHash);
    if (!seen) byHash.set(l.urlHash, l);
    else {
      const best = l.confidence > seen.confidence ? l : seen;
      byHash.set(l.urlHash, {
        ...best,
        id: seen.id,
        matched: [...new Set([...seen.matched, ...l.matched])],
        evidence: best.evidence ?? seen.evidence ?? l.evidence,
      });
    }
  }
  return [...byHash.values()];
}

/**
 * Records one listing an agent saw. A new one is found (or needs_human under
 * AUTO_MATCH_CONFIDENCE, with a review task); a removed one seen again has
 * reappeared and is filed again. On a site outside the catalog (`offCatalog`)
 * no agent can opt out, so the person gets an off_catalog task instead.
 */
export function recordListing(
  ctx: Context,
  tx: Tx,
  where: { personId: string; brokerSlug: string; offCatalog?: { domain: string } },
  l: PreparedListing,
  stored: Map<string, string>,
  stamp: string,
): { listing: { id: string; status: ListingStatus; isNew: boolean }; task?: string } {
  const snapshotPath = stored.get(l.id) ?? l.existing?.snapshotPath ?? null;
  const off = where.offCatalog;
  const offCatalogTask = (notes: string) =>
    addTask(tx, stamp, {
      kind: "off_catalog",
      personId: where.personId,
      listingId: l.id,
      brokerSlug: where.brokerSlug,
      notes,
    });
  const offNotes = (lead: string) =>
    `${lead} ${off?.domain} isn't in the catalog, so no agent can opt out there. Open the page (confidence ${l.confidence}); if it's this person, use the site's own opt-out and answer done. Otherwise answer not_me. Don't give the site anything it doesn't already show, and skip it if it asks for payment or a login.`;

  if (l.existing) {
    let status = l.existing.status;
    let taskId: string | undefined;
    const cameBack = status === "removed";
    if (cameBack) {
      assertTransition(status, "reappeared");
      status = "reappeared";
      if (off) {
        // Nothing files it again by itself, so it goes back to the person.
        assertTransition(status, "needs_human");
        status = "needs_human";
        taskId = offCatalogTask(offNotes("A page you opted out of is back."));
      } else {
        // A new opt-out is filed automatically; the person hears about it.
        taskId = addTask(tx, stamp, {
          kind: "notice",
          personId: where.personId,
          listingId: l.id,
          brokerSlug: where.brokerSlug,
          notes: `A listing on ${where.brokerSlug} that was removed is back. A new opt-out has been queued; nothing to do unless it needs you.`,
        });
      }
    }
    // A page that might have been someone else, and this time the search is sure.
    if (!off && status === "needs_human" && l.confidence >= AUTO_MATCH_CONFIDENCE && neverFiled(tx, l.id))
      status = "found";
    tx.update(listing)
      .set({
        lastSeen: stamp,
        status,
        ...(status !== l.existing.status ? { statusChangedAt: stamp } : {}),
        ...(cameBack ? { reappearedAt: stamp } : {}),
        matchedIdentifiers: l.matched,
        matchConfidence: l.confidence,
        snapshotPath,
      })
      .where(eq(listing.id, l.id))
      .run();
    return { listing: { id: l.id, status, isNew: false }, ...(taskId ? { task: taskId } : {}) };
  }

  const confident = !off && l.confidence >= AUTO_MATCH_CONFIDENCE;
  const status: ListingStatus = confident ? "found" : "needs_human";
  tx.insert(listing)
    .values({
      id: l.id,
      personId: where.personId,
      brokerSlug: where.brokerSlug,
      urlSealed: ctx.vault.seal(l.url, "listing.url"),
      urlHash: l.urlHash,
      matchedIdentifiers: l.matched,
      matchConfidence: l.confidence,
      snapshotPath,
      firstSeen: stamp,
      lastSeen: stamp,
      status,
    })
    .run();
  const taskId = off
    ? offCatalogTask(offNotes("A web search found a page that may be about this person."))
    : confident
      ? undefined
      : addTask(tx, stamp, {
          kind: "review_match",
          personId: where.personId,
          listingId: l.id,
          brokerSlug: where.brokerSlug,
          notes: `Possible listing on ${where.brokerSlug} (confidence ${l.confidence}). Is it this person?`,
        });
  return { listing: { id: l.id, status, isNew: true }, ...(taskId ? { task: taskId } : {}) };
}

/** Broker Break left it alone by itself: no person is asked about it, and nothing was ever filed for it. */
const neverFiled = (tx: Tx, listingId: string) =>
  autopilotState(tx) === "on" &&
  !tx
    .select({ id: removalRequest.id })
    .from(removalRequest)
    .where(eq(removalRequest.listingId, listingId))
    .limit(1)
    .get();

export function reportScan(ctx: Context, jobId: string, report: ScanReport, now: Date, opts: RunnerOptions = {}) {
  const job = ctx.db.select().from(scan).where(eq(scan.id, jobId)).get();
  if (!job) throw new PdError("unknown_job", `No job ${jobId}.`);
  if (job.finishedAt) throw new PdError("already_reported", `Job ${jobId} was already reported.`);
  const reissued = ctx.db
    .select({ id: scan.id })
    .from(scan)
    .where(and(eq(scan.personId, job.personId), eq(scan.brokerSlug, job.brokerSlug), gt(scan.startedAt, job.startedAt)))
    .get();
  if (reissued) {
    throw new PdError("lease_expired", `Job ${jobId} expired and was handed out again as ${reissued.id}.`);
  }
  const listings = checkFoundReport(report.result, report.listings, "listing");
  const captcha = blockedCaptcha(report.result, report.captcha);
  const check = blockedBotCheck(report.result, report.botCheck);
  const brokerRow = ctx.db.select().from(broker).where(eq(broker.slug, job.brokerSlug)).get();
  const prepared = prepareListings(ctx, job.personId, listings);
  for (const l of prepared) {
    const host = new URL(l.url).hostname;
    if (brokerRow && !onDomain(host, brokerRow.domain)) {
      throw new PdError("invalid_report", `Listing ${host} isn't on ${brokerRow.domain}.`);
    }
  }

  const outcome: {
    listings: { id: string; status: ListingStatus; isNew: boolean }[];
    rechecked: { listingId: string; outcome: "removed" | "still_listed"; status: ListingStatus }[];
    tasks: string[];
  } = { listings: [], rechecked: [], tasks: [] };
  const stamp = now.toISOString();
  const evidence = [
    ...prepared.flatMap((l) => (l.evidence ? [{ ownerId: l.id, source: l.evidence }] : [])),
    ...captchaEvidence(job.personId, captcha),
  ];

  return withEvidence(
    ctx,
    evidence,
    (stored) => {
      let unused: string | undefined;
      ctx.db.transaction((tx) => {
        tx.update(scan).set({ finishedAt: stamp, result: report.result }).where(eq(scan.id, jobId)).run();
        noteSiteVisit(ctx, tx, { site: job.brokerSlug, result: report.result, check, issuedAt: job.startedAt }, stamp);

        for (const l of prepared) {
          const r = recordListing(ctx, tx, { personId: job.personId, brokerSlug: job.brokerSlug }, l, stored, stamp);
          outcome.listings.push(r.listing);
          if (r.task) outcome.tasks.push(r.task);
        }

        if (job.purpose === "recheck" && (report.result === "found" || report.result === "not_found")) {
          const seen = new Set(prepared.map((l) => l.id));
          for (const r of dueRechecks(ctx, new Date(job.startedAt), {
            personId: job.personId,
            brokerSlug: job.brokerSlug,
          })) {
            outcome.rechecked.push(settleRecheck(tx, r.request.id, r.listing, seen.has(r.listing.id), stamp));
          }
        }

        if (report.result === "found" || report.result === "not_found") {
          closeSearchTasks(tx, job.personId, job.brokerSlug, stamp);
        }
        if (report.result === "blocked" || report.result === "error") {
          const t = askToSearchByHand(tx, job.personId, brokerRow, stamp, {
            create: report.result === "blocked",
            captcha,
            check,
            picture: stored.get(job.personId),
          });
          if (t.created) outcome.tasks.push(t.created);
          unused = t.unusedPicture;
        }

        audit(tx, ctx.actor, "job.report", "scan", jobId, {
          broker: job.brokerSlug,
          purpose: job.purpose,
          result: report.result,
          ...(check ? { check } : {}),
          listings: outcome.listings,
          rechecked: outcome.rechecked,
          tasks: outcome.tasks.length,
        });
      });
      if (unused) removeEvidence(ctx, unused);
      return { job: jobId, result: report.result, ...outcome };
    },
    opts,
  );
}

/**
 * A site turned the agent away (a bot check, a login wall), so a person searches it
 * instead: one open task per person and site, however many times the agent is blocked.
 */
function askToSearchByHand(
  tx: Tx,
  personId: string,
  b: BrokerRow | undefined,
  stamp: string,
  opts: { create: boolean; captcha?: CheckedCaptcha; check?: BotCheck; picture?: string },
): { created?: string; unusedPicture?: string } {
  if (!b) return { unusedPicture: opts.picture };
  // Its parent company's opt-out already covers this site, so a person needn't search it.
  if (opts.create && parentCovers(tx, personId, b, undefined, new Date(stamp))) return { unusedPicture: opts.picture };
  const fields = blockedTask(
    b.name,
    `${b.name} turned the agent away (a bot check or a login wall), so it couldn't look for this person there. Search the site yourself, then save the address of each listing that's them, or answer not listed. If you skip, the agent tries again in ${RETRY_AFTER_HOURS} hours.`,
    opts.captcha,
    opts.picture,
    stamp,
    opts.create ? "blocked" : "error",
    opts.check,
  );
  const open = tx
    .select({ id: task.id })
    .from(task)
    .where(and(eq(task.kind, "search"), eq(task.personId, personId), eq(task.brokerSlug, b.slug), isNull(task.doneAt)))
    .get();
  // While switched on there's only the record of the last block, which keeps the story of each.
  const record =
    autopilotState(tx) === "on" ? autoRecord(tx, { kind: "search", personId, brokerSlug: b.slug }) : undefined;
  if (record) {
    const unusedPicture = refreshBlockedTask(tx, record.id, fields, stamp);
    tx.update(task).set({ doneAt: stamp }).where(eq(task.id, record.id)).run();
    return { unusedPicture };
  }
  // Tried again under this pipeline: the open task is up to date, so it isn't retried right away again.
  if (open) return { unusedPicture: refreshBlockedTask(tx, open.id, fields, stamp) };
  if (!opts.create) return { unusedPicture: opts.picture };
  return { created: addTask(tx, stamp, { kind: "search", personId, brokerSlug: b.slug, ...fields }) };
}

/** A person's own search of a site, checked before it's recorded. */
export function prepareHandSearch(ctx: Context, t: typeof task.$inferSelect, urls: string[]) {
  const b = t.brokerSlug ? ctx.db.select().from(broker).where(eq(broker.slug, t.brokerSlug)).get() : undefined;
  if (!b || !t.personId) throw new PdError("invalid_task", `Task ${t.id} isn't a search of one site for one person.`);
  const prepared = prepareListings(
    ctx,
    t.personId,
    // A person looked and said it's them. Addresses pasted without https:// are taken as https.
    urls.map((url) => ({
      url: /^[a-z]+:\/\//i.test(url.trim()) ? url : `https://${url.trim()}`,
      matched: [],
      confidence: 100,
    })),
  ).map((l) => ({ ...l, matched: l.existing?.matchedIdentifiers ?? [] }));
  for (const l of prepared) {
    // Not the pasted host: a subdomain can carry a name.
    if (!onDomain(new URL(l.url).hostname, b.domain)) {
      throw new PdError("invalid_listing_url", `One of those addresses isn't on ${b.domain}.`);
    }
    if (l.existing?.status === "dismissed") {
      throw new PdError(
        "listing_dismissed",
        "One of those listings was answered as not this person before, so it's left alone. Save the others without it.",
      );
    }
  }
  return { broker: b, personId: t.personId, prepared };
}

/**
 * Records a person's own search like an agent's scan: the listings they saved
 * (none means not listed). With `rechecks` (the person was shown the listings
 * opted out on the site), the due rechecks are settled too: one whose address
 * they gave is still listed, the rest are gone.
 */
export function recordHandSearch(
  ctx: Context,
  tx: Tx,
  search: ReturnType<typeof prepareHandSearch>,
  stamp: string,
  now: Date,
  opts: { rechecks: boolean },
) {
  const { broker: b, personId, prepared } = search;
  const result = prepared.length ? "found" : "not_found";
  const rechecks = opts.rechecks ? dueRechecks(ctx, now, { personId, brokerSlug: b.slug }) : [];
  tx.insert(scan)
    .values({
      id: newId("scn"),
      personId,
      brokerSlug: b.slug,
      startedAt: stamp,
      finishedAt: stamp,
      agent: ctx.actor,
      result,
      purpose: rechecks.length ? "recheck" : "sweep",
    })
    .run();
  // A site that left the catalog can't be opted out by an agent, so its pages go to the person.
  const where = { personId, brokerSlug: b.slug, ...(b.inCatalog ? {} : { offCatalog: { domain: b.domain } }) };
  const listings = prepared.map((l) => {
    const r = recordListing(ctx, tx, where, l, new Map(), stamp).listing;
    // A match the agent wasn't sure of: the person just said it's them.
    if (b.inCatalog && !r.isNew && r.status === "needs_human" && closeReview(tx, l.id, stamp)) {
      setListingStatus(tx, l.id, "found", stamp);
      return { ...r, status: "found" as const };
    }
    return r;
  });
  const seen = new Set(prepared.map((l) => l.id));
  const rechecked = rechecks.map((r) => settleRecheck(tx, r.request.id, r.listing, seen.has(r.listing.id), stamp));
  return { result, listings, rechecked };
}

/** Answers a listing's open "is this them?" task as a match. True if there was one. */
function closeReview(tx: Tx, listingId: string, stamp: string): boolean {
  const open = tx
    .select({ id: task.id })
    .from(task)
    .where(and(eq(task.kind, "review_match"), eq(task.listingId, listingId), isNull(task.doneAt)))
    .get();
  if (open) tx.update(task).set({ doneAt: stamp, decision: "match" }).where(eq(task.id, open.id)).run();
  return Boolean(open);
}

/** An agent got an answer from a site, so a person no longer needs to search it by hand. */
function closeSearchTasks(tx: Tx, personId: string, brokerSlug: string, stamp: string) {
  tx.update(task)
    .set({ doneAt: stamp, decision: "agent_searched" })
    .where(
      and(
        eq(task.kind, "search"),
        eq(task.personId, personId),
        eq(task.brokerSlug, brokerSlug),
        or(isNull(task.doneAt), eq(task.decision, AUTO_DECISION)),
      ),
    )
    .run();
}

/** Gone: the listing is removed. Still there: file again, until MAX_OPT_OUT_ATTEMPTS. */
export function settleRecheck(
  tx: Tx,
  requestId: string,
  l: typeof listing.$inferSelect,
  stillListed: boolean,
  stamp: string,
): { listingId: string; outcome: "removed" | "still_listed"; status: ListingStatus } {
  const outcome = stillListed ? "still_listed" : "removed";
  tx.update(removalRequest).set({ outcome, outcomeAt: stamp }).where(eq(removalRequest.id, requestId)).run();
  let status: ListingStatus = "removed";
  if (stillListed) {
    const attempts =
      tx
        .select({ n: sql<number>`count(*)` })
        .from(removalRequest)
        .where(and(eq(removalRequest.listingId, l.id), eq(removalRequest.outcome, "still_listed")))
        .get()?.n ?? 0;
    status = attempts >= MAX_OPT_OUT_ATTEMPTS ? "failed" : "found";
  }
  setListingStatus(tx, l.id, status, stamp);
  return { listingId: l.id, outcome, status };
}

/**
 * Rechecks no agent can do (the record is behind an account) go to a person
 * as a task, answered removed or still_listed.
 */
export function queuePersonRechecks(ctx: Context, now: Date) {
  const stamp = now.toISOString();
  for (const r of dueRechecks(ctx, now)) {
    const b = ctx.db.select().from(broker).where(eq(broker.slug, r.request.brokerSlug)).get();
    if (!b || !entryOf(b).search?.requires_account) continue;
    const open = ctx.db
      .select({ id: task.id })
      .from(task)
      .where(and(eq(task.requestId, r.request.id), eq(task.kind, "recheck"), isNull(task.doneAt)))
      .get();
    if (open) continue;
    ctx.db.transaction((tx) => {
      // Nobody is asked, so there's nothing to come back for: the opt-out counts as sent.
      if (autopilotState(tx) === "on") {
        tx.update(removalRequest).set({ dueBy: null }).where(eq(removalRequest.id, r.request.id)).run();
      }
      addTask(tx, stamp, {
        kind: "recheck",
        personId: r.request.personId,
        brokerSlug: b.slug,
        listingId: r.listing.id,
        requestId: r.request.id,
        notes: `An opt-out was filed for a record on ${b.name}, which only shows to signed-in accounts. Check whether it's gone, then answer removed or still_listed.`,
      });
    });
  }
}
