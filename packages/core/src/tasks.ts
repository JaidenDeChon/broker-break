import { and, desc, eq, isNull } from "drizzle-orm";
import { audit, requirePerson } from "./audit";
import { blockedBy, blockLadder, publicCaptcha } from "./captcha";
import { requestDraftTx } from "./catalog/manage";
import { resumeAfterNotice } from "./connection-block";
import type { Context } from "./context";
import { listing, type TaskKind, task } from "./db/schema";
import { answerDraft } from "./drafts";
import { forField, PdError } from "./errors";
import { setListingStatus } from "./job-common";
import { markSent, markSkippedByPerson } from "./optouts";
import { prepareHandSearch, recordHandSearch, settleRecheck } from "./scans";
import { type TaskGuide, taskGuide } from "./task-guide";

/**
 * Things only a person can do: review a match, approve sending an ID, take a call.
 * With `guide`, each open task also carries the pages to open and its steps; those
 * links hold names, so asking for them is logged, and agents never get them.
 */
export function listTasks(ctx: Context, opts: { all?: boolean; personId?: string; guide?: boolean; now?: Date } = {}) {
  const where = and(
    opts.all ? undefined : isNull(task.doneAt),
    opts.personId ? eq(task.personId, opts.personId) : undefined,
  );
  if (opts.guide) requirePerson(ctx.actor, "see the links in tasks");
  type Row = Omit<typeof task.$inferSelect, "captcha"> & {
    captcha: ReturnType<typeof publicCaptcha>;
    ladder: ReturnType<typeof blockLadder>;
    blockedBy: ReturnType<typeof blockedBy>;
  };
  const rows: (ReturnType<typeof withDecisions<Row>>[number] & { guide?: TaskGuide })[] = withDecisions(
    ctx.db
      .select()
      .from(task)
      .where(where)
      .orderBy(desc(task.createdAt))
      .all()
      // The picture's stored path stays on the server; screens fetch it by task.
      .map(({ captcha, ...t }) => ({
        ...t,
        captcha: publicCaptcha(captcha),
        ladder: blockLadder(t),
        blockedBy: blockedBy(t.attempts),
      })),
  );
  if (!opts.guide) return rows;
  const open = rows.filter((t) => !t.doneAt);
  if (open.length) {
    audit(ctx.db, ctx.actor, "task.reveal", "task", null, { count: open.length, personId: opts.personId ?? null });
  }
  return rows.map((t) => (t.doneAt ? t : { ...t, guide: taskGuide(ctx, t, opts.now) }));
}

/** Adds the answers each task takes, for screens that show them as buttons. */
export const withDecisions = <T extends { kind: TaskKind }>(rows: T[]) =>
  rows.map((t) => ({ ...t, decisions: TASK_DECISIONS[t.kind] }));

/** The answers each kind of task takes. The first is the default where there's one. */
export const TASK_DECISIONS: Record<TaskKind, readonly string[]> = {
  review_match: ["match", "not_match"],
  approve: ["yes", "no"],
  captcha: ["done", "skip"],
  phone: ["done", "skip"],
  id_upload: ["done", "skip"],
  payment: ["done", "skip"],
  manual: ["done", "skip"],
  recheck: ["removed", "still_listed"],
  notice: ["ok"],
  off_catalog: ["done", "not_me"],
  setup: ["done", "skip"],
  draft_review: ["use", "dont_use"],
  search: ["found", "not_listed", "skip"],
  new_broker: ["draft", "skip"],
  take_over: ["done", "skip"],
};
export const ALL_DECISIONS = [...new Set(Object.values(TASK_DECISIONS).flat())];
const NEEDS_ANSWER: TaskKind[] = [
  "review_match",
  "approve",
  "recheck",
  "off_catalog",
  "draft_review",
  "search",
  "new_broker",
];
/** Listing addresses one search task takes at a time. */
export const MAX_FOUND_URLS = 20;

/**
 * Finishes a task with the person's answer, and moves the work on:
 * - review_match: match → found (queued for opt-out); not_match → dismissed.
 * - approve (send a redacted ID): yes → the opt-out is issued; no → the listing is marked failed.
 * - an opt-out step (captcha, phone, id_upload, payment, manual): done → the request counts
 *   as submitted and is rechecked after the turnaround; skip → the listing is marked failed
 *   (a broker-wide opt-out waits until the broker's recheck_days instead).
 * - recheck (by hand): removed or still_listed, as an agent's recheck would.
 * - off_catalog (a site outside the catalog): done → the person opted out there, so the listing
 *   counts as removed until a web search sees it again; not_me → dismissed.
 * - draft_review (an agent's draft of a site's opt-out): use → agents use it from now on;
 *   dont_use → the site stays handled by hand.
 * - search (a site turned the agent's search away): found, with `urls`, records those listings
 *   (queued for opt-out) as the person's own scan of the site; not_listed records a scan that
 *   found nothing; skip leaves it to the agent's next try. Either answer also settles the
 *   site's due rechecks: a listing that was opted out is still up only if its address is given.
 * - new_broker (a site the new-broker watch found): draft → an agent drafts its entry, which
 *   comes back as a draft_review; skip → nothing (it can still be added under Broker catalog).
 * Only people answer tasks; agents are refused.
 */
export function completeTask(
  ctx: Context,
  id: string,
  /** rechecks: false when the person wasn't shown the site's opted-out listings (a reply by message). */
  opts: { decision?: string; urls?: string[]; rechecks?: boolean } = {},
  now = new Date(),
) {
  requirePerson(ctx.actor, "finish a task");
  const t = ctx.db.select().from(task).where(eq(task.id, id)).get();
  if (!t) throw new PdError("task_not_found", `No task ${id}.`);
  if (t.doneAt) throw new PdError("task_done", `Task ${id} is already done.`);
  const allowed = TASK_DECISIONS[t.kind];
  if (!opts.decision && NEEDS_ANSWER.includes(t.kind)) {
    throw new PdError("decision_required", `This task needs --decision ${allowed.join(" or ")}.`);
  }
  const decision = opts.decision ?? allowed[0]!;
  if (!allowed.includes(decision)) {
    throw new PdError("invalid_decision", `A ${t.kind} task takes --decision ${allowed.join(" or ")}.`);
  }

  const urls = (opts.urls ?? []).map((u) => u.trim()).filter(Boolean);
  if (urls.length && decision !== "found") {
    throw new PdError("invalid_decision", "Only a search answered found takes listing addresses.");
  }
  if (decision === "found" && !urls.length) {
    throw new PdError("urls_required", "Give the address of at least one listing that's this person.", {
      field: "urls",
    });
  }
  if (urls.length > MAX_FOUND_URLS) {
    throw new PdError("invalid_decision", `Give at most ${MAX_FOUND_URLS} addresses.`, { field: "urls" });
  }
  const search =
    t.kind === "search" && decision !== "skip" ? forField("urls", () => prepareHandSearch(ctx, t, urls)) : undefined;

  const stamp = now.toISOString();
  let searched: ReturnType<typeof recordHandSearch> | undefined;
  ctx.db.transaction((tx) => {
    // Two answers at once (two tabs, a message and a click): only the first counts.
    if (tx.select({ doneAt: task.doneAt }).from(task).where(eq(task.id, id)).get()?.doneAt) {
      throw new PdError("task_done", `Task ${id} is already done.`);
    }
    if (search) searched = recordHandSearch(ctx, tx, search, stamp, now, { rechecks: opts.rechecks ?? true });
    else if (t.kind === "review_match") {
      setListingStatus(tx, t.listingId, decision === "match" ? "found" : "dismissed", stamp);
    } else if (t.kind === "approve" && decision === "no") setListingStatus(tx, t.listingId, "failed", stamp);
    else if (t.kind === "recheck" && t.requestId && t.listingId) {
      const l = tx.select().from(listing).where(eq(listing.id, t.listingId)).get();
      if (l) settleRecheck(tx, t.requestId, l, decision === "still_listed", stamp);
    } else if (t.kind === "draft_review") {
      answerDraft(tx, t.brokerSlug, decision === "use", stamp);
    } else if (t.kind === "new_broker" && decision === "draft" && t.brokerSlug) {
      requestDraftTx(tx, t.brokerSlug, stamp);
    } else if (t.kind === "off_catalog") {
      if (decision === "not_me") setListingStatus(tx, t.listingId, "dismissed", stamp);
      else {
        // No request to recheck: the person filed it themselves, and the next web search looks again.
        setListingStatus(tx, t.listingId, "submitted", stamp);
        setListingStatus(tx, t.listingId, "removed", stamp);
      }
    } else if (t.kind === "notice") resumeAfterNotice(ctx, tx, t.id, stamp);
    else if (t.requestId && decision === "done") markSent(tx, t.requestId, now);
    else if (t.requestId && decision === "skip") markSkippedByPerson(tx, t.requestId, now);
    tx.update(task).set({ doneAt: stamp, decision }).where(eq(task.id, id)).run();
  });
  audit(ctx.db, ctx.actor, "task.done", "task", id, {
    kind: t.kind,
    decision,
    ...(searched ? { listings: searched.listings, rechecked: searched.rechecked } : {}),
  });
  const done = ctx.db.select().from(task).where(eq(task.id, id)).get();
  return searched ? { ...done, listings: searched.listings, rechecked: searched.rechecked } : done;
}
