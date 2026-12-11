import { and, desc, eq, gt, inArray, isNull } from "drizzle-orm";
import { audit } from "./audit";
import type { Context } from "./context";
import type { Db, Tx } from "./db";
import { broker, type ListingStatus, listing, person, removalRequest, type TaskKind, task } from "./db/schema";
import { type BrokerRow, DAY, entryOf, onDomain } from "./job-common";
import { resolveSetting } from "./settings-keys";

/** Steps of an opt-out that only a person can do: HUMAN_STEPS in optouts.ts, and approving an ID. */
const STEP_KINDS: TaskKind[] = ["captcha", "phone", "id_upload", "payment", "manual", "approve"];
/** Kinds where two open tasks for the same person, site and listing ask the same thing. */
const ONE_AT_A_TIME: TaskKind[] = [...STEP_KINDS, "review_match", "off_catalog", "search"];
/**
 * Where a listing's opt-out has gone past any step a person was asked for, and why that closes it.
 * Not awaiting_confirmation: a person may be the one asked to click its link.
 */
const LISTING_MOVED_ON: Partial<Record<ListingStatus, string>> = {
  submitted: "The opt-out for this listing was already sent.",
  removed: "This listing is already gone from the site.",
  dismissed: "This listing was already marked as not this person.",
  failed: "This listing's opt-out was already closed as failed.",
};

type OpenTask = typeof task.$inferSelect;
type Closing = { id: string; kind: TaskKind; why: string; rule: string };

/**
 * Closes open tasks that stopped mattering, each with a plain sentence saying why,
 * so "Waiting on you" only holds what still needs a person. A task goes when:
 * - its listing moved on without it (the opt-out was sent, the listing is gone or dismissed),
 * - a newer opt-out for the same site went through without the step,
 * - another open task asks the same thing (the newest one stays),
 * - the site opts out through its parent company, whose opt-out for this person went through,
 * - it asks to send an ID the household now sends without asking,
 * - it's a notice about sites missing from the catalog that the catalog has since added.
 * Runs before tasks are queued (every scheduler tick and agent run), so nothing waits on a dead task.
 */
export function closeMootTasks(ctx: Context, now = new Date()): { closed: Closing[] } {
  const stamp = now.toISOString();
  const closed: Closing[] = [];
  ctx.db.transaction((tx) => {
    const open = tx.select().from(task).where(isNull(task.doneAt)).orderBy(desc(task.createdAt)).all();
    const brokers = new Map(
      tx
        .select()
        .from(broker)
        .all()
        .map((b) => [b.slug, b]),
    );
    const closing = new Set<string>();
    const close = (t: OpenTask, rule: string, why: string) => {
      if (closing.has(t.id)) return;
      closing.add(t.id);
      closed.push({ id: t.id, kind: t.kind, why, rule });
    };

    // Newest first, so the first of each kind and target stays.
    const seen = new Set<string>();
    for (const t of open) {
      if (!ONE_AT_A_TIME.includes(t.kind) || !t.personId || !t.brokerSlug) continue;
      const key = [t.kind, t.personId, t.brokerSlug, t.listingId ?? ""].join("|");
      if (seen.has(key))
        close(t, "duplicate", "Another open task asks for the same thing, so only the newest one stays.");
      else seen.add(key);
    }

    for (const t of open) {
      const why = mootReason(ctx, tx, t, brokers, now);
      if (why) close(t, why.rule, why.why);
    }

    for (const c of closed) {
      tx.update(task)
        .set({ doneAt: stamp, decision: "moot", closedWhy: c.why })
        .where(and(eq(task.id, c.id), isNull(task.doneAt)))
        .run();
      audit(tx, ctx.actor, "task.moot", "task", c.id, { kind: c.kind, rule: c.rule });
    }
  });
  return { closed };
}

function mootReason(
  ctx: Context,
  tx: Tx,
  t: OpenTask,
  brokers: Map<string, BrokerRow>,
  now: Date,
): { rule: string; why: string } | null {
  const l = t.listingId ? tx.select().from(listing).where(eq(listing.id, t.listingId)).get() : undefined;

  if (l && (STEP_KINDS.includes(t.kind) || t.kind === "recheck")) {
    const why = LISTING_MOVED_ON[l.status];
    // A recheck is about a listing that was already sent, so only gone or dismissed closes it.
    if (why && (t.kind !== "recheck" || l.status === "removed" || l.status === "dismissed")) {
      return { rule: "listing_moved_on", why };
    }
  }
  if (l && (t.kind === "review_match" || t.kind === "off_catalog") && l.status !== "needs_human") {
    return { rule: "listing_moved_on", why: "This listing was already sorted out, so there's nothing to answer." };
  }

  if (t.requestId) {
    const req = tx.select().from(removalRequest).where(eq(removalRequest.id, t.requestId)).get();
    if (t.kind === "recheck" && req?.outcome) {
      return { rule: "rechecked", why: "This listing was already rechecked." };
    }
    // Its own request settled another way, such as a confirmation link the app clicked.
    if (req && STEP_KINDS.includes(t.kind) && (req.result === "submitted" || req.result === "refused")) {
      return {
        rule: "request_settled",
        why:
          req.result === "submitted" ? "This opt-out was already sent." : "The site already turned this opt-out down.",
      };
    }
    if (req && STEP_KINDS.includes(t.kind)) {
      const sent = tx
        .select({ id: removalRequest.id })
        .from(removalRequest)
        .where(
          and(
            eq(removalRequest.personId, req.personId),
            eq(removalRequest.brokerSlug, req.brokerSlug),
            req.listingId ? eq(removalRequest.listingId, req.listingId) : isNull(removalRequest.listingId),
            gt(removalRequest.issuedAt, req.issuedAt),
            inArray(removalRequest.result, ["submitted", "awaiting_confirmation"]),
          ),
        )
        .get();
      if (sent) return { rule: "sent_another_way", why: "A newer opt-out for this site was sent without this step." };
    }
  }

  const b = t.brokerSlug ? brokers.get(t.brokerSlug) : undefined;
  if (b && t.personId && t.kind === "search") {
    const via = parentCovers(tx, t.personId, b, brokers, now);
    if (via) {
      return {
        rule: "parent",
        why: `${via.parent.name}'s opt-out went through and covers ${b.name}, so searching it by hand isn't needed.`,
      };
    }
  }

  if (
    t.kind === "approve" &&
    t.personId &&
    resolveSetting(ctx, "optout.send_id_without_asking", t.personId) &&
    // Without an ID on file the task is how the person hears they need to add one.
    tx.select({ id: person.idDocumentPath }).from(person).where(eq(person.id, t.personId)).get()?.id
  ) {
    return {
      rule: "id_without_asking",
      why: "You turned on sending the redacted ID without asking, so the app sends it.",
    };
  }

  // Notices from older versions, which listed sites missing from the catalog; newer ones ask per site (new_broker).
  if (t.kind === "notice" && t.notes && /in the catalog yet/.test(t.notes)) {
    const named = [...t.notes.matchAll(/\(([a-z0-9-]+(?:\.[a-z0-9-]+)+)\)/gi)].map((m) => m[1]!.toLowerCase());
    const catalog = [...brokers.values()].filter((x) => x.inCatalog);
    const has = (d: string) =>
      catalog.some((x) => onDomain(d, x.domain) || (entryOf(x).covers ?? []).some((c) => onDomain(d, c)));
    if (named.length && named.every(has)) {
      return { rule: "catalog_added", why: "Every site it named is in the broker catalog now." };
    }
  }
  return null;
}

/**
 * A site that opts out through its parent company, and the parent's opt-out for this
 * person that went through within the parent's recheck_days, if there is one.
 */
export function parentCovers(
  db: Tx | Db,
  personId: string,
  b: BrokerRow,
  brokers: Map<string, BrokerRow> | undefined,
  now: Date,
): { parent: BrokerRow; at: string } | null {
  if (entryOf(b).opt_out.method !== "parent" || !b.parentSlug) return null;
  const parent = brokers?.get(b.parentSlug) ?? db.select().from(broker).where(eq(broker.slug, b.parentSlug)).get();
  // As in dueOptOuts: a parent that itself opts out through another site files nothing.
  if (!parent || entryOf(parent).opt_out.method === "parent") return null;
  const since = new Date(now.getTime() - parent.recheckDays * DAY).toISOString();
  const sent = db
    .select({ submittedAt: removalRequest.submittedAt })
    .from(removalRequest)
    .where(
      and(
        eq(removalRequest.personId, personId),
        eq(removalRequest.brokerSlug, parent.slug),
        eq(removalRequest.result, "submitted"),
        gt(removalRequest.submittedAt, since),
      ),
    )
    .orderBy(desc(removalRequest.submittedAt))
    .get();
  return sent?.submittedAt ? { parent, at: sent.submittedAt } : null;
}
