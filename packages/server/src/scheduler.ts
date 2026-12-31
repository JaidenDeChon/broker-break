import {
  audit,
  autopilotOff,
  breachCheckDue,
  type Context,
  checkBreaches,
  checkMail,
  connectionPause,
  countDue,
  getSetting,
  keepCompanies,
  queueHumanSteps,
  RUN_STUCK_MINUTES,
  readCredential,
  runLetters,
  SWITCHED_OFF,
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
const LAST_CHECK = "scheduler.last_check";

/**
 * What a tick came to, in words for the dashboard: whether an agent run
 * happened, and if not, why. "Check now" shows it, so a check that starts no
 * run says so instead of looking like it started one.
 */
export interface CheckOutcome {
  /** ran: an agent run happened. idle: there was nothing for one to do. problem: something stopped it. */
  kind: "ran" | "idle" | "problem";
  message: string;
  /** Set when sites blocking this connection paused agents, so the dashboard can offer to run anyway. */
  reason?: "connection_paused";
}

export interface LastCheck {
  startedAt: string;
  finishedAt: string;
  outcome: CheckOutcome;
  /** Parts of the check that failed while the rest went on, in plain words. */
  problems?: string[];
}

/** What runAgent answers. Read loosely, since the runner is passed in. */
interface AgentResult {
  ran?: boolean;
  reason?: string;
  timedOut?: boolean;
  stopped?: boolean;
  stuck?: boolean;
  browserClosed?: boolean;
}

function describeTick(ctx: Context, result: Record<string, unknown>, opts: SchedulerOptions, now: Date): CheckOutcome {
  if (result.off) return { kind: "idle", message: SWITCHED_OFF };
  if (result.error) return { kind: "problem", message: `The check stopped with an error: ${result.error}` };
  if (result.agentError) return { kind: "problem", message: `The agent couldn't run: ${result.agentError}` };
  if (result.due === 0) {
    if (connectionPause(ctx.db, now)) {
      return {
        kind: "problem",
        reason: "connection_paused",
        message:
          "No run started: sites keep blocking this internet connection, so agents are paused. They try one site an hour. The notice under Waiting on you says what helps.",
      };
    }
    return {
      kind: "idle",
      message: "Nothing is due right now, so no run started. Each site is checked again on its own schedule.",
    };
  }
  if (!opts.runAgent) {
    return {
      kind: "problem",
      message: "Work is due, but this app was started with agent runs turned off (pd serve --no-agent).",
    };
  }
  const agent = result.agent as AgentResult | undefined;
  if (!agent?.ran) {
    return { kind: "problem", message: agent?.reason ?? "Work is due, but the agent didn't start a run." };
  }
  if (agent.stopped) return { kind: "ran", message: "The run was stopped." };
  if (agent.timedOut) return { kind: "ran", message: "The run reached its time limit. What's left goes next time." };
  if (agent.stuck) {
    return {
      kind: "ran",
      message: `The run got stuck: nothing happened for ${RUN_STUCK_MINUTES} minutes, so it was ended and its browser closed. What's left goes next time.`,
    };
  }
  if (agent.browserClosed) {
    return {
      kind: "ran",
      message: "The run ended when Chrome closed on your computer. What's left goes next time.",
    };
  }
  return { kind: "ran", message: "The run finished." };
}

/** What each step of a tick is called when it fails. The step's own error text goes to the log only: it can hold an address. */
const STEP_PROBLEMS = {
  mail: "The opt-out inboxes couldn't be checked this time.",
  emails: "Opt-out emails to sites couldn't be sent this time.",
  companies: "The list of companies couldn't be updated this time.",
  letters: "Letters to companies couldn't be sent this time.",
  breaches: "Email addresses couldn't be checked for data breaches this time.",
} as const;
type Step = keyof typeof STEP_PROBLEMS;

/** Runs one step of a tick. One that fails is noted in the result and never stops the ones after it. */
async function step(result: Record<string, unknown>, name: Step, run: () => Promise<unknown>) {
  try {
    result[name] = await run();
  } catch (e) {
    console.error(`scheduler: ${name} failed:`, (e as Error).message);
    result[name] = { error: (e as Error).message };
  }
}

const problemsOf = (result: Record<string, unknown>) =>
  Object.entries(STEP_PROBLEMS)
    .filter(([name]) => (result[name] as { error?: string } | undefined)?.error)
    .map(([, words]) => `${words} The next check tries again.`);

/** The last tick's outcome, or null before the first one finishes. */
export const lastCheck = (ctx: Context) => getSetting<LastCheck>(ctx.db, LAST_CHECK) ?? null;

/** Everything one tick does. A step that fails never stops the ones after it. */
async function work(ctx: Context, opts: SchedulerOptions, now: Date, result: Record<string, unknown>) {
  result.catalogSynced = syncCatalogIfChanged(ctx);
  await step(result, "mail", () => checkMail(ctx, now));
  // Email opt-outs go from the person's own inbox, with no agent; before tasks are queued, so they aren't asked of anyone.
  await step(result, "emails", () => sendEmailOptOuts(ctx, now));
  // Letters to companies, their replies and reminders. Only while Broker Break is switched on.
  await step(result, "companies", () => keepCompanies(ctx, now, opts.fetch));
  await step(result, "letters", () => runLetters(ctx, now));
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
    await step(result, "breaches", () => checkBreaches(ctx, now, { key, fetch: opts.fetch }));
  }
}

export async function tick(ctx: Context, opts: SchedulerOptions = {}, now = new Date()) {
  const result: Record<string, unknown> = { at: now.toISOString() };
  try {
    if (autopilotOff(ctx)) result.off = true;
    else await work(ctx, opts, now, result);
  } catch (e) {
    result.error = (e as Error).message;
  }
  const outcome = describeTick(ctx, result, opts, now);
  result.outcome = outcome;
  try {
    setSetting(ctx.db, LAST_TICK, result.at);
    setSetting(ctx.db, LAST_CHECK, {
      startedAt: now.toISOString(),
      finishedAt: new Date().toISOString(),
      outcome,
      problems: problemsOf(result),
    } satisfies LastCheck);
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

export interface CheckState {
  /** When the tick in progress started, or null. */
  runningSince: string | null;
  last: LastCheck | null;
}

/** Starts ticking. Returns a stop function. Ticks never overlap. */
export function startScheduler(ctx: Context, opts: SchedulerOptions = {}) {
  const every = Math.max(1, opts.everyMinutes ?? 60) * 60_000;
  /** When the tick in progress started; null between ticks. */
  let running: string | null = null;
  let stopped = false;
  const run = async (): Promise<{ started: boolean; reason?: string }> => {
    if (stopped) return { started: false, reason: "stopped" };
    if (running) return { started: false, reason: "already_running" };
    const now = new Date();
    running = now.toISOString();
    tick(ctx, opts, now)
      .catch((e) => console.error("scheduler: tick failed:", (e as Error).message))
      .finally(() => {
        running = null;
      });
    return { started: true };
  };
  const first = setTimeout(run, 5_000);
  const timer = setInterval(run, every);
  return {
    runNow: run,
    /** Whether a tick is going, and the last one's outcome: what "Check now" follows. */
    check: (): CheckState => ({ runningSince: running, last: lastCheck(ctx) }),
    stop: () => {
      stopped = true;
      clearTimeout(first);
      clearInterval(timer);
    },
  };
}
