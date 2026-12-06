import { and, desc, eq, inArray, isNull, notLike } from "drizzle-orm";
import { audit } from "./audit";
import type { Context } from "./context";
import { event, listing, removalRequest, task } from "./db/schema";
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
