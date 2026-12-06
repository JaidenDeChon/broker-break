import { and, desc, eq, gte, inArray, isNotNull, isNull, notLike } from "drizzle-orm";
import { audit } from "./audit";
import type { Context } from "./context";
import type { ListingStatus } from "./db/schema";
import { broker, event, listing, person, removalRequest, SCAN_RESULTS, scan, task } from "./db/schema";
import { PdError } from "./errors";
import { EXPOSED } from "./listing-status";
import { listPeople } from "./people";

/** Numbers for the dashboard. Nothing here decrypts identifier values. */

const DAY = 86_400_000;

/** A card per person: open listings, removals this month, steps waiting on them. */
export function householdOverview(ctx: Context, now = new Date()) {
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  const listings = ctx.db.select({ p: listing.personId, status: listing.status }).from(listing).all();
  const removed = ctx.db
    .select({ p: removalRequest.personId, at: removalRequest.outcomeAt })
    .from(removalRequest)
    .where(eq(removalRequest.outcome, "removed"))
    .all();
  const tasks = ctx.db.select({ p: task.personId }).from(task).where(isNull(task.doneAt)).all();
  return listPeople(ctx).map((p) => ({
    id: p.id,
    displayName: p.displayName,
    active: p.active,
    jurisdiction: p.jurisdiction,
    openListings: listings.filter((l) => l.p === p.id && EXPOSED.includes(l.status)).length,
    removedThisMonth: removed.filter((r) => r.p === p.id && (r.at ?? "") >= monthStart).length,
    removedTotal: listings.filter((l) => l.p === p.id && l.status === "removed").length,
    waitingOnYou: tasks.filter((t) => t.p === p.id).length,
  }));
}

/**
 * Open listings per person per day. A listing counts from when it was first
 * seen until it was removed (or, for one closed another way, its last sighting).
 */
export function exposureTrend(ctx: Context, days = 90, now = new Date()) {
  const removedAt = new Map<string, string>();
  for (const r of ctx.db
    .select({ l: removalRequest.listingId, at: removalRequest.outcomeAt })
    .from(removalRequest)
    .where(eq(removalRequest.outcome, "removed"))
    .all()) {
    if (r.l && r.at && (removedAt.get(r.l) ?? "") < r.at) removedAt.set(r.l, r.at);
  }
  const rows = ctx.db.select().from(listing).all();
  const closedAt = (l: (typeof rows)[number]) =>
    EXPOSED.includes(l.status) ? null : l.status === "removed" ? (removedAt.get(l.id) ?? l.lastSeen) : l.lastSeen;
  const end = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const people = listPeople(ctx).map((p) => ({ id: p.id, name: p.displayName }));
  const points = [];
  for (let i = days - 1; i >= 0; i--) {
    const dayEnd = new Date(end - i * DAY + DAY - 1).toISOString();
    const point: Record<string, string | number> = { date: dayEnd.slice(0, 10) };
    for (const p of people) {
      point[p.id] = rows.filter((l) => {
        if (l.personId !== p.id || l.status === "dismissed" || l.firstSeen > dayEnd) return false;
        const closed = closedAt(l);
        return !closed || closed > dayEnd;
      }).length;
    }
    points.push(point);
  }
  return { people, points };
}

/** The household's numbers for the overview's widgets. Counts and dates only; nothing is decrypted. */
export function dashboardStats(ctx: Context, now = new Date()) {
  const nowIso = now.toISOString();
  const ago = (days: number) => new Date(now.getTime() - days * DAY).toISOString();
  const brokers = ctx.db
    .select({ slug: broker.slug, name: broker.name, inCatalog: broker.inCatalog })
    .from(broker)
    .all();
  const nameOf = new Map(brokers.map((b) => [b.slug, b.name]));
  const listings = ctx.db
    .select({ id: listing.id, broker: listing.brokerSlug, status: listing.status, firstSeen: listing.firstSeen })
    .from(listing)
    .all();
  const removals = ctx.db
    .select({ l: removalRequest.listingId, at: removalRequest.outcomeAt })
    .from(removalRequest)
    .where(eq(removalRequest.outcome, "removed"))
    .all();

  const byStatus: Partial<Record<ListingStatus, number>> = {};
  for (const l of listings) byStatus[l.status] = (byStatus[l.status] ?? 0) + 1;
  const open = listings.filter((l) => EXPOSED.includes(l.status)).length;
  const removed = byStatus.removed ?? 0;

  // Days from first sighting to the removal that closed it, for listings that were removed.
  const firstSeen = new Map(listings.map((l) => [l.id, l.firstSeen]));
  const durations = removals
    .flatMap((r) => {
      const seen = r.l ? firstSeen.get(r.l) : undefined;
      return seen && r.at ? [(Date.parse(r.at) - Date.parse(seen)) / DAY] : [];
    })
    .sort((a, b) => a - b);
  const median = durations.length ? durations[Math.floor((durations.length - 1) / 2)]! : null;

  // Twelve weeks, oldest first, each starting on a Monday (UTC).
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const monday = today - ((now.getUTCDay() + 6) % 7) * DAY;
  const weeks = Array.from({ length: 12 }, (_, i) => {
    const start = monday - (11 - i) * 7 * DAY;
    const [from, to] = [new Date(start).toISOString(), new Date(start + 7 * DAY).toISOString()];
    const within = (at: string | null) => at !== null && at >= from && at < to;
    return {
      week: from.slice(0, 10),
      found: listings.filter((l) => l.status !== "dismissed" && within(l.firstSeen)).length,
      removed: removals.filter((r) => within(r.at)).length,
    };
  });

  const openByBroker = new Map<string, number>();
  for (const l of listings) {
    if (EXPOSED.includes(l.status)) openByBroker.set(l.broker, (openByBroker.get(l.broker) ?? 0) + 1);
  }
  const topBrokers = [...openByBroker]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 6)
    .map(([slug, n]) => ({ slug, name: nameOf.get(slug) ?? slug, open: n }));

  // Opt-outs sent and waiting for their recheck.
  const pending = ctx.db
    .select({ personId: removalRequest.personId, broker: removalRequest.brokerSlug, dueBy: removalRequest.dueBy })
    .from(removalRequest)
    .where(and(isNull(removalRequest.outcome), isNotNull(removalRequest.dueBy)))
    .all()
    .sort((a, b) => a.dueBy!.localeCompare(b.dueBy!));
  const weekOut = new Date(now.getTime() + 7 * DAY).toISOString();
  const rechecks = {
    overdue: pending.filter((r) => r.dueBy! < nowIso).length,
    thisWeek: pending.filter((r) => r.dueBy! >= nowIso && r.dueBy! < weekOut).length,
    later: pending.filter((r) => r.dueBy! >= weekOut).length,
    next: pending
      .filter((r) => r.dueBy! >= nowIso)
      .slice(0, 5)
      .map((r) => ({ personId: r.personId, broker: nameOf.get(r.broker) ?? r.broker, dueBy: r.dueBy! })),
  };

  // How the agents' searches went over the last 30 days. Many "blocked" means a site is fighting the browser.
  const scans = ctx.db
    .select({ result: scan.result, person: scan.personId, broker: scan.brokerSlug, purpose: scan.purpose })
    .from(scan)
    .where(and(gte(scan.startedAt, ago(30)), isNotNull(scan.result)))
    .all();
  const scanResults = Object.fromEntries(
    SCAN_RESULTS.map((r) => [r, scans.filter((s) => s.result === r).length]),
  ) as Record<(typeof SCAN_RESULTS)[number], number>;

  // Of every active person × catalog broker pair, how many were searched in the last 30 days.
  const active = new Set(
    ctx.db
      .select({ id: person.id })
      .from(person)
      .where(eq(person.active, true))
      .all()
      .map((p) => p.id),
  );
  const catalog = new Set(brokers.filter((b) => b.inCatalog).map((b) => b.slug));
  const searched = new Set(
    scans
      .filter((s) => s.purpose === "sweep" && active.has(s.person) && catalog.has(s.broker))
      .map((s) => `${s.person}:${s.broker}`),
  );

  return {
    open,
    removed,
    /** Share of listings ever found (not counting "not them") that are gone. */
    removalRate: open + removed ? removed / (open + removed) : null,
    medianDaysToRemoval: median === null ? null : Math.round(median * 10) / 10,
    waitingOnYou: ctx.db.select({ id: task.id }).from(task).where(isNull(task.doneAt)).all().length,
    byStatus,
    weeks,
    topBrokers,
    rechecks,
    scanResults,
    coverage: { searched: searched.size, possible: active.size * catalog.size },
  };
}

/**
 * Everything the board's drawer shows for one listing. The URL is decrypted,
 * which is logged like any reveal.
 */
export function listingDetail(ctx: Context, id: string) {
  const l = ctx.db.select().from(listing).where(eq(listing.id, id)).get();
  if (!l) throw new PdError("listing_not_found", `No listing ${id}.`);
  const requests = ctx.db
    .select()
    .from(removalRequest)
    .where(eq(removalRequest.listingId, id))
    .orderBy(desc(removalRequest.issuedAt))
    .all();
  const ids = [id, ...requests.map((r) => r.id)];
  const history = ctx.db
    .select()
    .from(event)
    // Opening the drawer is itself logged as a reveal; the history shows what happened to the listing.
    .where(and(inArray(event.entityId, ids), notLike(event.action, "%.reveal")))
    .orderBy(desc(event.id))
    .limit(100)
    .all();
  const tasks = ctx.db.select().from(task).where(eq(task.listingId, id)).orderBy(desc(task.createdAt)).all();
  audit(ctx.db, ctx.actor, "listing.reveal", "listing", id, { count: 1, personId: l.personId });
  return {
    id: l.id,
    personId: l.personId,
    broker: l.brokerSlug,
    status: l.status,
    url: ctx.vault.open(l.urlSealed, "listing.url"),
    matched: l.matchedIdentifiers,
    confidence: l.matchConfidence,
    firstSeen: l.firstSeen,
    lastSeen: l.lastSeen,
    evidence: [
      ...(l.snapshotPath ? [{ owner: l.id, kind: "listing" as const, at: l.lastSeen }] : []),
      ...requests
        .filter((r) => r.evidencePath)
        .map((r) => ({ owner: r.id, kind: "confirmation" as const, at: r.finishedAt })),
    ],
    requests: requests.map((r) => ({
      id: r.id,
      method: r.method,
      issuedAt: r.issuedAt,
      submittedAt: r.submittedAt,
      result: r.result,
      confirmationRef: r.confirmationRef,
      dueBy: r.dueBy,
      outcome: r.outcome,
      outcomeAt: r.outcomeAt,
    })),
    tasks,
    history: history.map((e) => ({ at: e.at, actor: e.actor, action: e.action, details: e.details })),
  };
}

/** The sealed evidence file behind a listing or request, decrypted. Logged. */
export function evidenceFor(ctx: Context, ownerId: string): { path: string; ownerId: string } {
  const l = ctx.db.select().from(listing).where(eq(listing.id, ownerId)).get();
  const r = l ? undefined : ctx.db.select().from(removalRequest).where(eq(removalRequest.id, ownerId)).get();
  const path = l?.snapshotPath ?? r?.evidencePath;
  if (!path) throw new PdError("evidence_not_found", "No evidence for that.");
  audit(ctx.db, ctx.actor, "evidence.reveal", l ? "listing" : "removal_request", ownerId);
  return { path, ownerId };
}

/** Recent audit events, newest first, for the activity page. They never hold personal values. */
export function recentActivity(ctx: Context, opts: { limit?: number; actor?: string } = {}) {
  return ctx.db
    .select()
    .from(event)
    .where(opts.actor ? and(eq(event.actor, opts.actor)) : undefined)
    .orderBy(desc(event.id))
    .limit(Math.min(opts.limit ?? 200, 1000))
    .all();
}
