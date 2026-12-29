import { and, eq, isNull } from "drizzle-orm";
import { audit } from "./audit";
import { autopilotOn } from "./autopilot";
import { botCheckWords, SKIPPED_BLOCKS } from "./captcha";
import type { Context } from "./context";
import { type BotCheck, broker, message, removalRequest, scan, task } from "./db/schema";
import { PdError } from "./errors";
import { newId } from "./ids";
import { supersede } from "./messaging";
import { resolveSetting } from "./settings-keys";

/**
 * The agent hands a bot check to a person and waits, in the same browser:
 * a take_over task goes out on every channel, the person passes the check in
 * the run's live view on the dashboard and answers done (or skip), and the
 * agent carries on from the page it was on. Nobody answering in time ends it
 * as before: the agent reports the job blocked.
 */
export const HANDOFF_MINUTES = 10;

/** The person and site a scan or opt-out job is for. */
function jobTarget(ctx: Context, jobId: string) {
  const row = jobId.startsWith("scn_")
    ? ctx.db.select({ p: scan.personId, b: scan.brokerSlug }).from(scan).where(eq(scan.id, jobId)).get()
    : jobId.startsWith("opt_")
      ? ctx.db
          .select({ p: removalRequest.personId, b: removalRequest.brokerSlug })
          .from(removalRequest)
          .where(eq(removalRequest.id, jobId))
          .get()
      : undefined;
  if (!row)
    throw new PdError("unknown_job", "Hand over only a scan (scn_...) or opt-out (opt_...) job you were given.");
  const b = ctx.db.select({ domain: broker.domain }).from(broker).where(eq(broker.slug, row.b)).get();
  return { personId: row.p, brokerSlug: row.b, site: b?.domain ?? row.b };
}

/** Asks a person to take over the run's browser. One open handoff per run. */
export function askForHandoff(ctx: Context, opts: { job: string; run: string; botCheck?: BotCheck }, now = new Date()) {
  const skip = opts.botCheck ? SKIPPED_BLOCKS[opts.botCheck.kind] : undefined;
  if (skip) {
    throw new PdError(
      "not_for_a_person",
      `Don't wait for a person here: ${skip}, and nobody can get past that in your browser. Report the job blocked now with this botCheck and move on.`,
    );
  }
  if (autopilotOn(ctx) && !resolveSetting(ctx, "captcha.ask_me")) {
    throw new PdError(
      "not_for_a_person",
      "Don't wait for a person: this household has Broker Break run by itself. Report the job blocked now with this botCheck and move on; the site is tried again later.",
    );
  }
  if (openHandoff(ctx, opts.run)) throw new PdError("handoff_open", "This run is already waiting on a person.");
  const target = jobTarget(ctx, opts.job);
  const minutes = HANDOFF_MINUTES;
  const by = opts.botCheck ? botCheckWords(opts.botCheck) : null;
  const id = newId("tsk");
  ctx.db
    .insert(task)
    .values({
      id,
      kind: "take_over",
      personId: target.personId,
      brokerSlug: target.brokerSlug,
      runId: opts.run,
      jobId: opts.job,
      createdAt: now.toISOString(),
      notes: [
        `The agent is stuck on ${target.site}'s bot check${by ? ` (${by.who}: ${by.what})` : ""} and is waiting for you, in the same browser.`,
        `Open the dashboard's Runs page, pass the check in "The agent's browser", then answer done and the agent carries on from there.`,
        `It waits ${minutes} minutes; answer skip if you can't, and it moves on.`,
      ].join(" "),
    })
    .run();
  audit(ctx.db, ctx.actor, "handoff.ask", "task", id, { run: opts.run, broker: target.brokerSlug });
  return { taskId: id, site: target.site, minutes };
}

/** done or skip once a person answered; null while waiting. */
export function handoffAnswer(ctx: Context, taskId: string): "done" | "skip" | null {
  const t = ctx.db.select({ doneAt: task.doneAt, decision: task.decision }).from(task).where(eq(task.id, taskId)).get();
  if (!t?.doneAt) return null;
  return t.decision === "done" ? "done" : "skip";
}

/**
 * Closes take_over tasks nobody can act on any more: a job's once it's
 * reported, a run's when it ends, or any past its deadline (the agent stopped waiting, crashed or was stopped).
 */
export function expireHandoffs(ctx: Context, opts: { run?: string; job?: string } = {}, now = new Date()) {
  const cutoff = new Date(now.getTime() - HANDOFF_MINUTES * 60_000).toISOString();
  const open = ctx.db
    .select({ id: task.id, createdAt: task.createdAt, runId: task.runId, jobId: task.jobId })
    .from(task)
    .where(and(eq(task.kind, "take_over"), isNull(task.doneAt)))
    .all()
    .filter((t) => (opts.job ? t.jobId === opts.job : opts.run ? t.runId === opts.run : t.createdAt <= cutoff));
  for (const t of open) expireHandoff(ctx, t.id, now);
  return open.length;
}

/** Nobody answered in time: the task closes and its messages stop taking replies. */
export function expireHandoff(ctx: Context, taskId: string, now = new Date()) {
  const closed = ctx.db
    .update(task)
    .set({ doneAt: now.toISOString(), decision: "timed_out" })
    .where(and(eq(task.id, taskId), isNull(task.doneAt)))
    .run();
  if (!closed.changes) return false;
  supersede(
    ctx,
    ctx.db
      .select({ id: message.id })
      .from(message)
      .where(and(eq(message.taskId, taskId), isNull(message.supersededAt)))
      .all()
      .map((m) => m.id),
  );
  audit(ctx.db, ctx.actor, "handoff.expire", "task", taskId);
  return true;
}

/** The run's open handoff, if it's waiting on a person. */
export function openHandoff(ctx: Context, run: string) {
  return ctx.db
    .select({ id: task.id, createdAt: task.createdAt, jobId: task.jobId })
    .from(task)
    .where(and(eq(task.kind, "take_over"), eq(task.runId, run), isNull(task.doneAt)))
    .get();
}

/** A handoff this run asked for on this job, open or answered. */
export function handoffFor(ctx: Context, opts: { run: string; job: string; task: string }) {
  return ctx.db
    .select({ id: task.id })
    .from(task)
    .where(and(eq(task.id, opts.task), eq(task.kind, "take_over"), eq(task.runId, opts.run), eq(task.jobId, opts.job)))
    .get();
}

/**
 * Waits for the person's answer, checking every few seconds, for at most
 * `forMs` (a tool call can't wait the whole time) and never past the
 * handoff's deadline, where it times out. "waiting": call again.
 */
export async function waitForHandoff(
  ctx: Context,
  taskId: string,
  opts: { forMs?: number; everyMs?: number; minutes?: number } = {},
): Promise<"done" | "skip" | "timed_out" | "waiting"> {
  const t = ctx.db.select({ createdAt: task.createdAt }).from(task).where(eq(task.id, taskId)).get();
  if (!t) throw new PdError("task_not_found", `No task ${taskId}.`);
  const deadline = new Date(t.createdAt).getTime() + (opts.minutes ?? HANDOFF_MINUTES) * 60_000;
  const stop = Math.min(deadline, Date.now() + (opts.forMs ?? 240_000));
  for (;;) {
    const answer = handoffAnswer(ctx, taskId);
    if (answer) return answer;
    if (Date.now() >= deadline) {
      // An answer that lands as it times out still counts.
      return expireHandoff(ctx, taskId) ? "timed_out" : (handoffAnswer(ctx, taskId) ?? "timed_out");
    }
    if (Date.now() >= stop) return "waiting";
    await Bun.sleep(Math.min(opts.everyMs ?? 3_000, Math.max(0, stop - Date.now())));
  }
}

/**
 * After a person used the agent's browser on a blocked site (and maybe passed
 * its check), the site's search is tried again on the next run instead of
 * after the usual wait. The next report clears the mark.
 */
export function retryBlockedSoon(ctx: Context, taskId: string) {
  const t = ctx.db.select().from(task).where(eq(task.id, taskId)).get();
  // Only searches: an opt-out's puzzle task is one the person may be filing by hand, and a
  // retry could file it twice.
  if (!t || t.doneAt || t.kind !== "search") return false;
  ctx.db.update(task).set({ retrySoon: true }).where(eq(task.id, taskId)).run();
  audit(ctx.db, ctx.actor, "block.retry_soon", "task", taskId, { broker: t.brokerSlug });
  return true;
}
