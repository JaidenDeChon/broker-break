import { and, desc, eq, gte, ne, sql } from "drizzle-orm";
import { audit } from "./audit";
import type { Context } from "./context";
import { agentRun, agentRunStep, event } from "./db/schema";
import { PdError } from "./errors";
import { expireHandoffs } from "./handoff";
import { newId } from "./ids";

/**
 * Tokens the agent's AI used, per run the app started. A run is recorded as
 * it starts; its MCP server (pd mcp --run) adds each job it hands out, so
 * jobs taken by anyone else at the same time aren't counted to it. When the
 * run ends it gets what the AI reported; one that reported nothing (a local
 * server that doesn't say, a run that was stopped) is kept with
 * usageReported false, so the dashboard can say how many runs aren't
 * counted. A run's tokens are split evenly over its jobs, so the split by
 * job kind and by person is approximate.
 */

/** One model turn's tokens. `cached` is the part of `input` read from the provider's cache. */
export type TurnUsage = { input: number; output: number; cached: number };
/** A run's tokens so far; `reported` once any turn said. */
export type RunUsage = TurnUsage & { reported: boolean };

export const emptyUsage = (): RunUsage => ({ input: 0, output: 0, cached: 0, reported: false });

/** Adds a turn to a run's total, in place. A turn that reported nothing adds nothing. */
export function addUsage(total: RunUsage, turn: TurnUsage | null) {
  if (!turn) return total;
  total.input += turn.input;
  total.output += turn.output;
  total.cached += turn.cached;
  total.reported = true;
  return total;
}

/** Claude Code's --output-format json usage: input_tokens leaves out the cached parts, so they're added back. */
export function claudeCodeUsage(u: unknown): TurnUsage | null {
  if (!u || typeof u !== "object") return null;
  const n = (k: string) => {
    const v = (u as Record<string, unknown>)[k];
    return typeof v === "number" && Number.isFinite(v) ? v : 0;
  };
  const cached = n("cache_read_input_tokens");
  return { input: n("input_tokens") + n("cache_creation_input_tokens") + cached, output: n("output_tokens"), cached };
}

type ClaudeResult = { result?: unknown; num_turns?: number; total_cost_usd?: number; is_error?: boolean };

/** One line of Claude Code's --output-format stream-json. */
export type ClaudeStreamLine = {
  type?: string;
  message?: { id?: string; content?: unknown; usage?: unknown };
  usage?: unknown;
} & ClaudeResult;

/**
 * Reads Claude Code's --output-format stream-json, one JSON object a line, as
 * it arrives: the run's tokens and its final result. The result line has the
 * run's total; without one (the run was stopped), each assistant message's
 * usage is added up. A message can arrive in parts that repeat its usage, so
 * each counts once. `onLine` sees every line, and `onUsage` the tokens so far.
 */
export class ClaudeStreamReader {
  private buffer = "";
  private messages = new Map<string, TurnUsage | null>();
  private result: ClaudeStreamLine | null = null;
  /** Everything read, for a run that ends without a result. */
  out = "";

  constructor(private hooks: { onLine?: (m: ClaudeStreamLine) => void; onUsage?: (u: RunUsage) => void } = {}) {}

  push(chunk: string) {
    this.out += chunk;
    this.buffer += chunk;
    let i = this.buffer.indexOf("\n");
    while (i >= 0) {
      this.line(this.buffer.slice(0, i));
      this.buffer = this.buffer.slice(i + 1);
      i = this.buffer.indexOf("\n");
    }
    return this;
  }

  end() {
    if (this.buffer) this.line(this.buffer);
    this.buffer = "";
    return this;
  }

  read(): { usage: RunUsage; result: ClaudeResult | null } {
    return { usage: streamUsage(this.messages, this.result), result: this.result };
  }

  private line(line: string) {
    let m: ClaudeStreamLine;
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    if (!m || typeof m !== "object") return;
    if (m.type === "result") this.result = m;
    else if (m.type === "assistant" && m.message) {
      this.messages.set(m.message.id ?? `#${this.messages.size}`, claudeCodeUsage(m.message.usage));
      this.hooks.onUsage?.(streamUsage(this.messages, null));
    }
    this.hooks.onLine?.(m);
  }
}

export const readClaudeStream = (out: string) => new ClaudeStreamReader().push(out).end().read();

/** A Claude Code stream's tokens: the result line's total, else each message's once. */
export function streamUsage(messages: Map<string, TurnUsage | null>, result: { usage?: unknown } | null): RunUsage {
  const usage = emptyUsage();
  const total = result ? claudeCodeUsage(result.usage) : null;
  if (total) return addUsage(usage, total);
  for (const u of messages.values()) addUsage(usage, u);
  return usage;
}

/** What a job.issue event says about the job: its kind and, for a person's job, whose. */
function jobOf(entity: string, details: Record<string, unknown> | null) {
  const d = details ?? {};
  const personId = typeof d.personId === "string" ? d.personId : null;
  const kind =
    entity === "scan"
      ? d.purpose === "recheck"
        ? "recheck"
        : "scan"
      : entity === "removal_request"
        ? "opt_out"
        : entity === "email_confirmation"
          ? "confirm_email"
          : typeof d.kind === "string"
            ? d.kind
            : entity;
  const broker = typeof d.broker === "string" ? d.broker : null;
  return { kind, personId, broker };
}

/** How a run ended. */
export type RunOutcome = Exclude<(typeof agentRun.$inferSelect)["outcome"], "running">;

/** A run that failed before its AI did anything: no tokens, no jobs. */
const neverStarted = (r: { usageReported: boolean; jobs: unknown[]; outcome: string }) =>
  !r.usageReported && r.jobs.length === 0 && r.outcome === "error";

/** Records a run as it starts. Its id goes to pd mcp --run, so the jobs it hands out are added to it. */
export function startAgentRun(ctx: Context, r: { actor: string; provider: string; model?: string | null }) {
  const id = newId("run");
  const at = new Date().toISOString();
  ctx.db
    .insert(agentRun)
    .values({
      id,
      startedAt: at,
      finishedAt: at,
      actor: r.actor,
      provider: r.provider,
      model: r.model ?? null,
      usageReported: false,
      outcome: "running",
    })
    .run();
  return id;
}

/** Adds a job just handed out to its run, from the job.issue event that handing it out wrote. */
export function addRunJob(ctx: Context, runId: string, jobId: string) {
  const issued = ctx.db
    .select({ entity: event.entity, details: event.details })
    .from(event)
    .where(and(eq(event.action, "job.issue"), eq(event.entityId, jobId)))
    .orderBy(desc(event.id))
    .get();
  if (!issued) return;
  const job = JSON.stringify({ id: jobId, ...jobOf(issued.entity, issued.details) });
  const changed = ctx.db
    .update(agentRun)
    .set({ jobs: sql`json_insert(${agentRun.jobs}, '$[#]', json(${job}))` })
    .where(and(eq(agentRun.id, runId), eq(agentRun.outcome, "running")))
    .run();
  if (changed.changes === 0) throw new PdError("unknown_run", "That agent run isn't running.");
}

/**
 * Records how a run ended and the tokens its AI reported. A run that failed
 * before it did anything (no tokens, no jobs, like a missing claude command)
 * is removed rather than shown as a run that wasn't counted, unless it has a
 * log, which says what went wrong; the token report leaves those out.
 */
export function finishAgentRun(
  ctx: Context,
  id: string,
  r: { usage: RunUsage; costUsd?: number | null; outcome: RunOutcome },
) {
  const row = ctx.db.select().from(agentRun).where(eq(agentRun.id, id)).get();
  if (!row) return;
  const reported = r.usage.reported;
  const logged = ctx.db.select({ id: agentRunStep.id }).from(agentRunStep).where(eq(agentRunStep.runId, id)).get();
  if (neverStarted({ usageReported: reported, jobs: row.jobs, outcome: r.outcome }) && !logged) {
    ctx.db.delete(agentRun).where(eq(agentRun.id, id)).run();
    return;
  }
  ctx.db
    .update(agentRun)
    .set({
      finishedAt: new Date().toISOString(),
      usageReported: reported,
      inputTokens: reported ? r.usage.input : 0,
      cachedTokens: reported ? r.usage.cached : 0,
      outputTokens: reported ? r.usage.output : 0,
      costUsd: r.costUsd ?? null,
      outcome: r.outcome,
    })
    .where(eq(agentRun.id, id))
    .run();
  audit(ctx.db, ctx.actor, "agent.run", "agent_run", id, {
    provider: row.provider,
    jobs: row.jobs.length,
    tokens: reported ? r.usage.input + r.usage.output : null,
    outcome: r.outcome,
  }); // A person asked to take over this run's browser has nothing left to do.
  expireHandoffs(ctx, { run: id });
}

export const USAGE_RANGES = ["day", "week", "month", "year"] as const;
export type UsageRange = (typeof USAGE_RANGES)[number];

const DAY = 86_400_000;
const SPAN: Record<UsageRange, number> = { day: 24, week: 7, month: 30, year: 12 };

/** Throws for a time zone this runtime doesn't know. */
export function checkTimeZone(timeZone: string) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
  } catch {
    throw new PdError("invalid_args", `"${timeZone}" isn't a time zone.`);
  }
  return timeZone;
}

/**
 * The key of the bucket an instant falls in, in a time zone: "2026-12-09T13"
 * for an hour, "2026-12-09" for a day, "2026-12" for a month. Keys are wall
 * clock, so daylight saving changes don't move a run to the wrong day.
 */
function keyer(range: UsageRange, timeZone: string) {
  const f = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  });
  return (t: number) => {
    const p = Object.fromEntries(f.formatToParts(t).map((x) => [x.type, x.value]));
    const month = `${p.year}-${p.month}`;
    return range === "year" ? month : range === "day" ? `${month}-${p.day}T${p.hour}` : `${month}-${p.day}`;
  };
}

/**
 * This range's bucket keys, oldest first, and the range before's. Hours step
 * back from now (a repeated hour in the fall shows once); days and months
 * are counted on the calendar, which has no daylight saving.
 */
function bucketKeys(range: UsageRange, now: Date, key: (t: number) => string) {
  const n = SPAN[range];
  const keys: string[] = [];
  if (range === "day") {
    for (let i = 2 * n - 1; i >= 0; i--) {
      const k = key(now.getTime() - i * 3_600_000);
      if (keys.at(-1) !== k) keys.push(k);
    }
    return { previous: keys.slice(0, -n), current: keys.slice(-n) };
  }
  const [y, m, d] = key(now.getTime()).split(/[-T]/).map(Number) as [number, number, number];
  for (let i = 2 * n - 1; i >= 0; i--) {
    const c = range === "year" ? new Date(Date.UTC(y, m - 1 - i, 1)) : new Date(Date.UTC(y, m - 1, d - i));
    keys.push(c.toISOString().slice(0, range === "year" ? 7 : 10));
  }
  return { previous: keys.slice(0, n), current: keys.slice(n) };
}

type Share = { tokens: number; jobs: number };
const bump = (m: Map<string, Share>, key: string, tokens: number, jobs: number) => {
  const s = m.get(key) ?? { tokens: 0, jobs: 0 };
  s.tokens += tokens;
  s.jobs += jobs;
  m.set(key, s);
};
const ranked = (m: Map<string, Share>) =>
  [...m].map(([id, s]) => ({ id, tokens: Math.round(s.tokens), jobs: s.jobs })).sort((a, b) => b.tokens - a.tokens);

/**
 * Token use over a range, for the Activity page: a point per bucket in the
 * viewer's time zone, totals against the range before, and splits by AI, job
 * kind and person. Runs still going aren't counted yet. Counts and ids only.
 */
export function tokenReport(ctx: Context, range: UsageRange = "week", timeZone = "UTC", now = new Date()) {
  const key = keyer(range, checkTimeZone(timeZone));
  const { previous, current } = bucketKeys(range, now, key);
  const index = new Map(current.map((k, i) => [k, i]));
  const before = new Set(previous);
  // Comfortably before the earliest bucket; the keys decide what counts.
  const since = new Date(now.getTime() - (range === "year" ? 800 : range === "day" ? 3 : 2 * SPAN[range] + 2) * DAY);
  const runs = ctx.db
    .select()
    .from(agentRun)
    .where(and(gte(agentRun.startedAt, since.toISOString()), ne(agentRun.outcome, "running")))
    .all()
    .filter((r) => !neverStarted(r));
  const points = current.map((k) => ({ key: k, input: 0, output: 0, cached: 0 }));
  const byProvider = new Map<string, Share & { runs: number }>();
  const byKind = new Map<string, Share>();
  const byPerson = new Map<string, Share>();
  // reportedJobs and jobTokens: jobs in runs that reported tokens and those runs' tokens, for a per-job average.
  const totals = {
    input: 0,
    output: 0,
    cached: 0,
    runs: 0,
    unreported: 0,
    jobs: 0,
    reportedJobs: 0,
    jobTokens: 0,
    costUsd: 0,
    costRuns: 0,
  };
  let previousTokens = 0;
  for (const r of runs) {
    const k = key(Date.parse(r.startedAt));
    const tokens = r.inputTokens + r.outputTokens;
    if (before.has(k)) previousTokens += tokens;
    const i = index.get(k);
    if (i === undefined) continue;
    const point = points[i]!;
    point.input += r.inputTokens;
    point.output += r.outputTokens;
    point.cached += r.cachedTokens;
    totals.input += r.inputTokens;
    totals.output += r.outputTokens;
    totals.cached += r.cachedTokens;
    totals.runs++;
    totals.jobs += r.jobs.length;
    if (!r.usageReported) totals.unreported++;
    if (r.costUsd !== null) {
      totals.costUsd += r.costUsd;
      totals.costRuns++;
    }
    const p = byProvider.get(r.provider) ?? { tokens: 0, jobs: 0, runs: 0 };
    p.tokens += tokens;
    p.jobs += r.jobs.length;
    p.runs++;
    byProvider.set(r.provider, p);
    if (!r.usageReported) continue;
    if (r.jobs.length === 0) {
      bump(byKind, "no_job", tokens, 0);
      continue;
    }
    totals.reportedJobs += r.jobs.length;
    totals.jobTokens += tokens;
    const each = tokens / r.jobs.length;
    for (const j of r.jobs) {
      bump(byKind, j.kind, each, 1);
      bump(byPerson, j.personId ?? "", each, 1);
    }
  }
  return {
    range,
    points,
    totals: { ...totals, tokens: totals.input + totals.output, previousTokens },
    byProvider: [...byProvider]
      .map(([id, s]) => ({ id, tokens: s.tokens, jobs: s.jobs, runs: s.runs }))
      .sort((a, b) => b.tokens - a.tokens),
    byKind: ranked(byKind),
    byPerson: ranked(byPerson),
  };
}

export type TokenReport = ReturnType<typeof tokenReport>;
