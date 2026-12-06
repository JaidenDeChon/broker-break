import { and, desc, eq, isNull } from "drizzle-orm";
import { audit } from "./audit";
import type { Context } from "./context";
import { listing, task } from "./db/schema";
import { PdError } from "./errors";
import { assertTransition } from "./listing-status";

/** Things only a person can do: review a match, solve a captcha, take a call. */
export function listTasks(ctx: Context, opts: { all?: boolean; personId?: string } = {}) {
  const where = and(
    opts.all ? undefined : isNull(task.doneAt),
    opts.personId ? eq(task.personId, opts.personId) : undefined,
  );
  return ctx.db.select().from(task).where(where).orderBy(desc(task.createdAt)).all();
}

export type MatchDecision = "match" | "not_match";

export function completeTask(ctx: Context, id: string, opts: { decision?: MatchDecision } = {}) {
  const t = ctx.db.select().from(task).where(eq(task.id, id)).get();
  if (!t) throw new PdError("task_not_found", `No task ${id}.`);
  if (t.doneAt) throw new PdError("task_done", `Task ${id} is already done.`);

  ctx.db.transaction((tx) => {
    if (t.kind === "review_match") {
      if (!opts.decision) {
        throw new PdError("decision_required", "A match review needs --decision match or --decision not_match.");
      }
      if (t.listingId) {
        const l = tx.select().from(listing).where(eq(listing.id, t.listingId)).get();
        if (l) {
          const to = opts.decision === "match" ? "found" : "dismissed";
          assertTransition(l.status, to);
          tx.update(listing).set({ status: to }).where(eq(listing.id, l.id)).run();
        }
      }
    }
    tx.update(task).set({ doneAt: new Date().toISOString() }).where(eq(task.id, id)).run();
  });
  audit(ctx.db, ctx.actor, "task.done", "task", id, { kind: t.kind, decision: opts.decision ?? null });
  return ctx.db.select().from(task).where(eq(task.id, id)).get();
}
