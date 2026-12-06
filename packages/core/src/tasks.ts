import { and, desc, eq, isNull } from "drizzle-orm";
import { audit } from "./audit";
import type { Context } from "./context";
import { type TaskKind, task } from "./db/schema";
import { PdError } from "./errors";
import { markSubmittedByPerson, setListingStatus } from "./optouts";

/** Things only a person can do: review a match, approve sending an ID, take a call. */
export function listTasks(ctx: Context, opts: { all?: boolean; personId?: string } = {}) {
  const where = and(
    opts.all ? undefined : isNull(task.doneAt),
    opts.personId ? eq(task.personId, opts.personId) : undefined,
  );
  return ctx.db.select().from(task).where(where).orderBy(desc(task.createdAt)).all();
}

/** The answers each kind of task takes. The first is the default where there's one. */
export const TASK_DECISIONS: Record<TaskKind, readonly string[]> = {
  review_match: ["match", "not_match"],
  approve: ["yes", "no"],
  captcha: ["done", "skip"],
  phone: ["done", "skip"],
  id_upload: ["done", "skip"],
  payment: ["done", "skip"],
  manual: ["done", "skip"],
};
export const ALL_DECISIONS = [...new Set(Object.values(TASK_DECISIONS).flat())];
const NEEDS_ANSWER: TaskKind[] = ["review_match", "approve"];

/**
 * Finishes a task with the person's answer, and moves the work on:
 * - review_match: match → found (queued for opt-out); not_match → dismissed.
 * - approve (send a redacted ID): yes → the opt-out is issued; no → the listing is marked failed.
 * - an opt-out step (captcha, phone, id_upload, payment, manual): done → the request counts
 *   as submitted and is rechecked after the turnaround; skip → the listing is marked failed.
 */
export function completeTask(ctx: Context, id: string, opts: { decision?: string } = {}, now = new Date()) {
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

  ctx.db.transaction((tx) => {
    if (t.kind === "review_match") setListingStatus(tx, t.listingId, decision === "match" ? "found" : "dismissed");
    else if (t.kind === "approve" && decision === "no") setListingStatus(tx, t.listingId, "failed");
    else if (t.requestId && decision === "done") markSubmittedByPerson(tx, t.requestId, now);
    else if (t.requestId && decision === "skip") setListingStatus(tx, t.listingId, "failed");
    tx.update(task).set({ doneAt: now.toISOString(), decision }).where(eq(task.id, id)).run();
  });
  audit(ctx.db, ctx.actor, "task.done", "task", id, { kind: t.kind, decision });
  return ctx.db.select().from(task).where(eq(task.id, id)).get();
}
