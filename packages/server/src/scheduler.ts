import {
  audit,
  type Context,
  checkMail,
  countDue,
  getSetting,
  queueHumanSteps,
  setSetting,
  syncCatalogIfChanged,
} from "@broker-break/core";

/**
 * The in-app scheduler. Every tick (hourly by default) it syncs the broker
 * catalog, checks opt-out inboxes, queues steps only a person can do, and,
 * when jobs are due and an agent is configured, starts one agent run. How
 * often each person's brokers are checked comes from their settings; the
 * tick only asks what's due.
 */

export type AgentRunner = (ctx: Context, opts: { maxJobs: number }) => Promise<unknown>;

export interface SchedulerOptions {
  /** Minutes between ticks. */
  everyMinutes?: number;
  maxJobsPerRun?: number;
  runAgent?: AgentRunner;
}

const LAST_TICK = "scheduler.last_tick";

export async function tick(ctx: Context, opts: SchedulerOptions = {}, now = new Date()) {
  const result: Record<string, unknown> = { at: now.toISOString() };
  try {
    result.catalogSynced = syncCatalogIfChanged(ctx);
    result.mail = await checkMail(ctx, now).catch(() => ({ error: true }));
    queueHumanSteps(ctx, now);
    result.due = countDue(ctx, now);
    if (opts.runAgent && (result.due as number) > 0) {
      result.agent = await opts.runAgent(ctx, { maxJobs: opts.maxJobsPerRun ?? 10 });
    }
  } catch (e) {
    result.error = (e as Error).message;
  }
  setSetting(ctx.db, LAST_TICK, result.at);
  audit(ctx.db, ctx.actor, "scheduler.tick", "scheduler", null, {
    due: result.due ?? null,
    ranAgent: Boolean(result.agent),
    error: Boolean(result.error),
  });
  return result;
}

export const lastTick = (ctx: Context) => getSetting<string>(ctx.db, LAST_TICK) ?? null;

/** Starts ticking. Returns a stop function. Ticks never overlap. */
export function startScheduler(ctx: Context, opts: SchedulerOptions = {}) {
  const every = Math.max(1, opts.everyMinutes ?? 60) * 60_000;
  let running = false;
  let stopped = false;
  const run = async () => {
    if (running || stopped) return;
    running = true;
    try {
      await tick(ctx, opts);
    } finally {
      running = false;
    }
  };
  const first = setTimeout(run, 5_000);
  const timer = setInterval(run, every);
  return {
    runNow: run,
    stop: () => {
      stopped = true;
      clearTimeout(first);
      clearInterval(timer);
    },
  };
}
