import {
  audit,
  breachCheckDue,
  type Context,
  checkBreaches,
  checkMail,
  countDue,
  getSetting,
  queueHumanSteps,
  readCredential,
  sendEmailOptOuts,
  setSetting,
  syncCatalogIfChanged,
} from "@broker-break/core";

/**
 * The in-app scheduler. Every tick (hourly by default) it syncs the broker
 * catalog, checks opt-out inboxes, sends email opt-outs, queues steps only a person can do, checks
 * Have I Been Pwned when a key is set and the interval has passed, and,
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
  /** The Have I Been Pwned key; read from the hibp_key secret or the dashboard when not given. "" turns breach watch off. */
  hibpKey?: string;
  /** For tests: the fetch breach watch uses. */
  fetch?: typeof fetch;
}

const LAST_TICK = "scheduler.last_tick";

export async function tick(ctx: Context, opts: SchedulerOptions = {}, now = new Date()) {
  const result: Record<string, unknown> = { at: now.toISOString() };
  try {
    result.catalogSynced = syncCatalogIfChanged(ctx);
    result.mail = await checkMail(ctx, now).catch((e: Error) => {
      console.error("scheduler: mail check failed:", e.message);
      return { error: e.message };
    });
    // Email opt-outs go from the person's own inbox, with no agent; before tasks are queued, so they aren't asked of anyone.
    result.emails = await sendEmailOptOuts(ctx, now).catch((e: Error) => {
      console.error("scheduler: sending opt-out emails failed:", e.message);
      return { error: e.message };
    });
    queueHumanSteps(ctx, now);
    result.due = countDue(ctx, now);
    if (opts.runAgent && (result.due as number) > 0) {
      // An agent failure (no credential, a crash) doesn't fail the tick; the rest of it still ran.
      try {
        result.agent = await opts.runAgent(ctx, { maxJobs: opts.maxJobsPerRun ?? 10 });
      } catch (e) {
        result.agentError = (e as Error).message;
      }
    }
    // After the agent, so opt-outs don't wait on a slow lookup. A failure waits RETRY_AFTER_HOURS.
    const key = opts.hibpKey ?? readCredential(ctx, "hibp_key");
    if (breachCheckDue(ctx, now, key)) {
      result.breaches = await checkBreaches(ctx, now, { key, fetch: opts.fetch }).catch((e: Error) => {
        console.error("scheduler: breach check failed:", e.message);
        return { error: e.message };
      });
    }
  } catch (e) {
    result.error = (e as Error).message;
  }
  try {
    setSetting(ctx.db, LAST_TICK, result.at);
    audit(ctx.db, ctx.actor, "scheduler.tick", "scheduler", null, {
      due: result.due ?? null,
      ranAgent: Boolean((result.agent as { ran?: boolean } | undefined)?.ran),
      agentError: Boolean(result.agentError),
      error: Boolean(result.error),
    });
  } catch (e) {
    console.error("scheduler: couldn't record the tick:", (e as Error).message);
  }
  return result;
}

export const lastTick = (ctx: Context) => getSetting<string>(ctx.db, LAST_TICK) ?? null;

/** Starts ticking. Returns a stop function. Ticks never overlap. */
export function startScheduler(ctx: Context, opts: SchedulerOptions = {}) {
  const every = Math.max(1, opts.everyMinutes ?? 60) * 60_000;
  let running = false;
  let stopped = false;
  const run = async (): Promise<{ started: boolean; reason?: string }> => {
    if (stopped) return { started: false, reason: "stopped" };
    if (running) return { started: false, reason: "already_running" };
    running = true;
    tick(ctx, opts)
      .catch((e) => console.error("scheduler: tick failed:", (e as Error).message))
      .finally(() => {
        running = false;
      });
    return { started: true };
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
