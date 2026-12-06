import { and, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { audit } from "./audit";
import type { BrokerEntry } from "./catalog/schema";
import { syncCatalogIfChanged } from "./catalog/sync";
import type { Context } from "./context";
import type { Tx } from "./db";
import { broker, type IdentifierKind, identifier, type ListingStatus, listing, person, scan, task } from "./db/schema";
import { PdError } from "./errors";
import { removeEvidence, storeEvidence } from "./evidence";
import { newId } from "./ids";
import { assertTransition } from "./listing-status";
import { resolveSetting } from "./settings-keys";

/**
 * The job engine. `nextJob` decides what is due and hands out only the data
 * that one job needs; `reportJob` records what the agent found. Any agent
 * that follows this loop behaves the same way.
 */

export const LEASE_MINUTES = 120;
/** At or above this, a new listing goes straight to "found"; below it, a person reviews it. */
export const AUTO_MATCH_CONFIDENCE = 70;
const MAX_SEARCH_URLS = 8;

/** A blocked or failed search is retried after this long, not after the full interval. */
export const RETRY_AFTER_HOURS = 24;

const CLOSED: ListingStatus[] = ["removed", "dismissed", "failed"];

/* Identifiers ------------------------------------------------------------ */

interface Ident {
  kind: IdentifierKind;
  value: string;
  current: boolean;
}

function identifiersFor(ctx: Context, personId: string): Ident[] {
  return ctx.db
    .select()
    .from(identifier)
    .where(eq(identifier.personId, personId))
    .all()
    .map((r) => ({
      kind: r.kind,
      value: ctx.vault.open(r.valueSealed, `identifier.value.${r.kind}`),
      current: r.isCurrent,
    }));
}

function ageFrom(dob: string, now: Date): number {
  const d = new Date(`${dob}T00:00:00Z`);
  let age = now.getUTCFullYear() - d.getUTCFullYear();
  const beforeBirthday =
    now.getUTCMonth() < d.getUTCMonth() || (now.getUTCMonth() === d.getUTCMonth() && now.getUTCDate() < d.getUTCDate());
  if (beforeBirthday) age--;
  return age;
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\w\s-]/g, "")
    .trim()
    .replace(/[\s_]+/g, "-");

function splitName(full: string) {
  const parts = full.trim().split(/\s+/);
  return {
    first: parts[0] ?? "",
    middle: parts.length > 2 ? parts.slice(1, -1).join(" ") : "",
    last: parts.length > 1 ? parts[parts.length - 1]! : "",
  };
}

function splitCity(value: string) {
  const m = value.match(/^(.*?),\s*([A-Za-z]{2})$/);
  return m ? { city: m[1]!.trim(), state: m[2]!.toUpperCase() } : { city: value.trim(), state: "" };
}

/** Fills a search URL template. Returns null if it needs a value we don't have. */
export function fillTemplate(template: string, values: Record<string, string>): string | null {
  let missing = false;
  const url = template.replace(/\{(\w+)\}/g, (_, key: string) => {
    const v = values[key];
    if (!v) missing = true;
    return encodeURIComponent(v ?? "");
  });
  return missing ? null : url;
}

/* Due work ------------------------------------------------------------------ */

export interface ScanJob {
  id: string;
  kind: "scan";
  personId: string;
  issuedAt: string;
  leaseExpiresAt: string;
  broker: {
    slug: string;
    name: string;
    domain: string;
    parent?: string;
    search: NonNullable<BrokerEntry["search"]>;
    notes?: string;
  };
  /** Only the values this broker's search uses. */
  search: { names: string[]; cities: string[]; phones?: string[]; emails?: string[]; urls: string[] };
  /** For judging whether a result is this person. Never type these into a site. */
  match: { age?: number; pastCities: string[]; relatives: string[] };
  playbook: string;
  report: string;
}

interface Candidate {
  personId: string;
  broker: typeof broker.$inferSelect;
  neverScanned: boolean;
  isParent: boolean;
}

/** Active people with at least one name or alias: the only people a search can be built for. */
function searchablePeople(ctx: Context, personId?: string) {
  const active = ctx.db
    .select()
    .from(person)
    .where(personId ? and(eq(person.active, true), eq(person.id, personId)) : eq(person.active, true))
    .all();
  const named = new Set(
    ctx.db
      .selectDistinct({ p: identifier.personId })
      .from(identifier)
      .where(inArray(identifier.kind, ["name", "alias"]))
      .all()
      .map((r) => r.p),
  );
  return { ready: active.filter((p) => named.has(p.id)), unnamed: active.filter((p) => !named.has(p.id)) };
}

function dueCandidates(ctx: Context, opts: { personId?: string }, now: Date): Candidate[] {
  const people = searchablePeople(ctx, opts.personId).ready;
  const brokers = ctx.db.select().from(broker).where(eq(broker.inCatalog, true)).all();
  // A parent company is one other entries point to, or one whose opt-out covers other brands.
  const parents = new Set([
    ...brokers.map((b) => b.parentSlug).filter(Boolean),
    ...brokers.filter((b) => ((b.entry as Partial<BrokerEntry>).covers ?? []).length > 0).map((b) => b.slug),
  ]);
  const leaseCutoff = new Date(now.getTime() - LEASE_MINUTES * 60_000).toISOString();

  // Only searches that got an answer count toward the interval. Blocked or failed
  // ones are retried after RETRY_AFTER_HOURS.
  const lastAnswered = new Map<string, string>();
  const lastAttempt = new Map<string, string>();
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
    if (r.answered) lastAnswered.set(`${r.p}|${r.b}`, r.answered);
    if (r.attempted) lastAttempt.set(`${r.p}|${r.b}`, r.attempted);
  }
  const leased = new Set(
    ctx.db
      .select({ p: scan.personId, b: scan.brokerSlug })
      .from(scan)
      .where(and(isNull(scan.finishedAt), gt(scan.startedAt, leaseCutoff)))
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
  const retryCutoff = now.getTime() - RETRY_AFTER_HOURS * 3_600_000;

  const out: Candidate[] = [];
  for (const p of people) {
    const known = resolveSetting(ctx, "frequency.known_listing_days", p.id);
    const sweep = resolveSetting(ctx, "frequency.full_sweep_days", p.id);
    for (const b of brokers) {
      const entry = b.entry as Partial<BrokerEntry>;
      // Brokers without a public search are handled by opt-outs alone (phase 3).
      if (!entry.search || entry.search.requires_account) continue;
      const jurisdictions = entry.jurisdictions ?? ["AZ"];
      if (!jurisdictions.includes(p.jurisdiction as never)) continue;
      const key = `${p.id}|${b.slug}`;
      if (leased.has(key)) continue;
      const answered = lastAnswered.get(key);
      const attempted = lastAttempt.get(key);
      const days = openListings.has(key) ? known : sweep;
      if (answered && new Date(answered).getTime() + days * 86_400_000 > now.getTime()) continue;
      if (attempted && attempted !== answered && new Date(attempted).getTime() > retryCutoff) continue;
      out.push({ personId: p.id, broker: b, neverScanned: !attempted, isParent: parents.has(b.slug) });
    }
  }
  // Never-scanned first, then parent companies (one opt-out covers many brands), then tier.
  return out.sort(
    (a, b) =>
      Number(b.neverScanned) - Number(a.neverScanned) ||
      Number(b.isParent) - Number(a.isParent) ||
      a.broker.tier - b.broker.tier ||
      a.broker.slug.localeCompare(b.broker.slug) ||
      a.personId.localeCompare(b.personId),
  );
}

function buildScanJob(ctx: Context, c: Candidate, id: string, now: Date): ScanJob {
  const entry = c.broker.entry as unknown as BrokerEntry & { search: NonNullable<BrokerEntry["search"]> };
  const ids = identifiersFor(ctx, c.personId);
  const names = [...new Set(ids.filter((i) => i.kind === "name" || i.kind === "alias").map((i) => i.value))];
  const cities = ids.filter((i) => i.kind === "city" && i.current).map((i) => i.value);
  const by = new Set(entry.search.by);
  const phones = by.has("phone") ? ids.filter((i) => i.kind === "phone").map((i) => i.value) : undefined;
  const emails = by.has("email") ? ids.filter((i) => i.kind === "email").map((i) => i.value) : undefined;

  const urls: string[] = [];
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
      phone: phones?.[0]?.replace(/^\+1/, "") ?? "",
      email: emails?.[0] ?? "",
    });
    if (url && !urls.includes(url)) urls.push(url);
    if (urls.length >= MAX_SEARCH_URLS) break;
  }

  const dob = ids.find((i) => i.kind === "dob")?.value;
  return {
    id,
    kind: "scan",
    personId: c.personId,
    issuedAt: now.toISOString(),
    leaseExpiresAt: new Date(now.getTime() + LEASE_MINUTES * 60_000).toISOString(),
    broker: {
      slug: c.broker.slug,
      name: c.broker.name,
      domain: c.broker.domain,
      ...(c.broker.parentSlug ? { parent: c.broker.parentSlug } : {}),
      search: entry.search,
      ...(entry.notes ? { notes: entry.notes } : {}),
    },
    search: {
      names,
      cities,
      ...(phones ? { phones } : {}),
      ...(emails ? { emails } : {}),
      urls,
    },
    match: {
      ...(dob ? { age: ageFrom(dob, now) } : {}),
      pastCities: ids.filter((i) => i.kind === "city" && !i.current).map((i) => i.value),
      relatives: ids.filter((i) => i.kind === "relative").map((i) => i.value),
    },
    playbook: "agents/skills/scan.md",
    report: `pd report ${id} --input <file>`,
  };
}

export interface NextResult {
  job: ScanJob | null;
  reason?: string;
  /** Active people who can't be searched yet, and why. */
  skipped?: { personId: string; reason: string }[];
  catalogSynced?: boolean;
}

export function nextJob(
  ctx: Context,
  opts: { personId?: string; kind?: "scan" | "optout" | "confirm" } = {},
  now = new Date(),
): NextResult {
  const synced = syncCatalogIfChanged(ctx);
  if (opts.kind && opts.kind !== "scan") {
    return { job: null, reason: `${opts.kind} jobs arrive in phase 3.` };
  }
  const skipped = searchablePeople(ctx, opts.personId).unnamed.map((p) => ({
    personId: p.id,
    reason: "no legal name recorded; add one with --legal-name",
  }));
  const extras = { ...(skipped.length ? { skipped } : {}), ...(synced ? { catalogSynced: true } : {}) };
  const c = dueCandidates(ctx, opts, now)[0];
  if (!c) return { job: null, reason: "Nothing is due.", ...extras };

  const id = newId("scn");
  const job = buildScanJob(ctx, c, id, now);
  ctx.db.transaction((tx) => {
    tx.insert(scan)
      .values({ id, personId: c.personId, brokerSlug: c.broker.slug, startedAt: now.toISOString(), agent: ctx.actor })
      .run();
    audit(tx, ctx.actor, "job.issue", "scan", id, {
      personId: c.personId,
      broker: c.broker.slug,
      handedOut: {
        names: job.search.names.length,
        cities: job.search.cities.length,
        phones: job.search.phones?.length ?? 0,
        emails: job.search.emails?.length ?? 0,
        age: job.match.age !== undefined,
        relatives: job.match.relatives.length,
      },
    });
  });
  return { job, ...extras };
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
}

export function normalizeListingUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    // Don't echo the value: listing URLs contain names.
    throw new PdError("invalid_listing_url", "A listing URL isn't a valid URL.");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:")
    throw new PdError("invalid_listing_url", "Listing URLs use http(s).");
  u.hash = "";
  u.hostname = u.hostname.toLowerCase().replace(/^www\./, "");
  const path = u.pathname.replace(/\/+$/, "") || "/";
  return `${u.protocol}//${u.hostname}${u.port ? `:${u.port}` : ""}${path}${u.search}`;
}

/** Signals an agent may name in `matched`. Free text could carry personal values, so nothing else is accepted. */
export const MATCH_SIGNALS = ["name", "alias", "age", "city", "address", "phone", "email", "relative"] as const;

export function reportJob(ctx: Context, jobId: string, report: ScanReport, now = new Date()) {
  if (!jobId.startsWith("scn_")) throw new PdError("unknown_job", `${jobId} isn't a job id.`);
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
  if (!(SCAN_REPORT_RESULTS as readonly string[]).includes(report.result)) {
    throw new PdError("invalid_report", `result must be one of ${SCAN_REPORT_RESULTS.join(", ")}.`);
  }
  const listings = report.listings ?? [];
  if (report.result === "found" && listings.length === 0) {
    throw new PdError("invalid_report", 'A "found" report needs at least one listing.');
  }
  if (report.result !== "found" && listings.length > 0) {
    throw new PdError("invalid_report", 'Only a "found" report can include listings.');
  }
  const brokerRow = ctx.db.select().from(broker).where(eq(broker.slug, job.brokerSlug)).get();
  const prepared = listings.map((l) => {
    if (!Number.isFinite(l.confidence) || l.confidence < 0 || l.confidence > 100) {
      throw new PdError("invalid_report", "confidence must be 0 to 100.");
    }
    const bad = l.matched.find((m) => !(MATCH_SIGNALS as readonly string[]).includes(m));
    if (bad !== undefined) {
      throw new PdError("invalid_report", `matched lists signal kinds only: ${MATCH_SIGNALS.join(", ")}.`);
    }
    const url = normalizeListingUrl(l.url);
    const host = new URL(url).hostname;
    if (brokerRow && !(host === brokerRow.domain || host.endsWith(`.${brokerRow.domain}`))) {
      throw new PdError("invalid_report", `Listing ${host} isn't on ${brokerRow.domain}.`);
    }
    const urlHash = ctx.vault.hash(url, `listing.url:${job.personId}`);
    const existing = ctx.db
      .select()
      .from(listing)
      .where(and(eq(listing.personId, job.personId), eq(listing.urlHash, urlHash)))
      .get();
    return { ...l, matched: [...new Set(l.matched)], url, urlHash, existing, id: existing?.id ?? newId("lst") };
  });

  // Evidence is sealed to disk before the transaction, and removed again if the report fails.
  const stored: string[] = [];
  const evidencePaths = new Map<string, string>();
  try {
    for (const l of prepared) {
      if (!l.evidence) continue;
      const path = storeEvidence(ctx, l.evidence, l.id);
      stored.push(path);
      evidencePaths.set(l.id, path);
    }
  } catch (e) {
    for (const path of stored) removeEvidence(ctx, path);
    throw e;
  }

  const outcome: { listings: { id: string; status: ListingStatus; isNew: boolean }[]; tasks: string[] } = {
    listings: [],
    tasks: [],
  };
  const stamp = now.toISOString();
  const addTask = (tx: Tx, values: Omit<typeof task.$inferInsert, "id" | "createdAt">) => {
    const id = newId("tsk");
    tx.insert(task)
      .values({ ...values, id, createdAt: stamp })
      .run();
    outcome.tasks.push(id);
  };

  try {
    ctx.db.transaction((tx) => {
      tx.update(scan).set({ finishedAt: stamp, result: report.result }).where(eq(scan.id, jobId)).run();

      for (const l of prepared) {
        const snapshotPath = evidencePaths.get(l.id) ?? l.existing?.snapshotPath ?? null;
        if (l.existing) {
          let status = l.existing.status;
          if (status === "removed") {
            assertTransition(status, "reappeared");
            status = "reappeared";
          }
          tx.update(listing)
            .set({
              lastSeen: stamp,
              status,
              matchedIdentifiers: l.matched,
              matchConfidence: l.confidence,
              snapshotPath,
            })
            .where(eq(listing.id, l.id))
            .run();
          outcome.listings.push({ id: l.id, status, isNew: false });
          continue;
        }
        const confident = l.confidence >= AUTO_MATCH_CONFIDENCE;
        const status: ListingStatus = confident ? "found" : "needs_human";
        tx.insert(listing)
          .values({
            id: l.id,
            personId: job.personId,
            brokerSlug: job.brokerSlug,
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
        outcome.listings.push({ id: l.id, status, isNew: true });
        if (!confident) {
          addTask(tx, {
            kind: "review_match",
            personId: job.personId,
            listingId: l.id,
            notes: `Possible listing on ${job.brokerSlug} (confidence ${l.confidence}). Is it this person?`,
          });
        }
      }

      if (report.result === "blocked") {
        addTask(tx, {
          kind: "captcha",
          personId: job.personId,
          notes: `${job.brokerSlug} blocked the search (bot check). A person can search it by hand; otherwise it's retried in ${RETRY_AFTER_HOURS} hours.`,
        });
      }

      audit(tx, ctx.actor, "job.report", "scan", jobId, {
        broker: job.brokerSlug,
        result: report.result,
        listings: outcome.listings,
        tasks: outcome.tasks.length,
      });
    });
  } catch (e) {
    for (const path of stored) removeEvidence(ctx, path);
    throw e;
  }
  return { job: jobId, result: report.result, ...outcome };
}

/** How many scans are due right now, without leasing any. Lets the scheduler skip starting an agent. */
export function countDue(ctx: Context, now = new Date()): number {
  return dueCandidates(ctx, {}, now).length;
}
