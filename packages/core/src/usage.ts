import { and, eq, gte, lte } from "drizzle-orm";
import { audit } from "./audit";
import type { Context } from "./context";
import { agentRun, event } from "./db/schema";
import { newId } from "./ids";

/**
 * Tokens the agent's AI used, per run the app started. Runs record what the
 * AI reported; one that reported nothing (a local server that doesn't say, a
 * run that was stopped) is kept with usageReported false, so the dashboard
 * can say how many runs aren't counted. A run's tokens are split evenly over
 * the jobs it took, so the split by job kind and by person is approximate.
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
  return { kind, personId };
}

export interface AgentRunRecord {
  startedAt: Date;
  finishedAt: Date;
  actor: string;
  provider: string;
  model?: string | null;
  usage: RunUsage;
  costUsd?: number | null;
  outcome: "ok" | "timeout" | "error";
}

/** Records a finished run, with the jobs its actor took while it ran. */
export function recordAgentRun(ctx: Context, r: AgentRunRecord) {
  const from = r.startedAt.toISOString();
  const to = r.finishedAt.toISOString();
  const jobs = ctx.db
    .select({ entity: event.entity, details: event.details })
    .from(event)
    .where(and(eq(event.action, "job.issue"), eq(event.actor, r.actor), gte(event.at, from), lte(event.at, to)))
    .all()
    .map((e) => jobOf(e.entity, e.details));
  const id = newId("run");
  const reported = r.usage.reported;
  ctx.db
    .insert(agentRun)
    .values({
      id,
      startedAt: from,
      finishedAt: to,
      actor: r.actor,
      provider: r.provider,
      model: r.model ?? null,
      usageReported: reported,
      inputTokens: reported ? r.usage.input : 0,
      cachedTokens: reported ? r.usage.cached : 0,
      outputTokens: reported ? r.usage.output : 0,
      costUsd: r.costUsd ?? null,
      jobs,
      outcome: r.outcome,
    })
    .run();
  audit(ctx.db, ctx.actor, "agent.run", "agent_run", id, {
    provider: r.provider,
    jobs: jobs.length,
    tokens: reported ? r.usage.input + r.usage.output : null,
    outcome: r.outcome,
  });
  return id;
}

export const USAGE_RANGES = ["day", "week", "month", "year"] as const;
export type UsageRange = (typeof USAGE_RANGES)[number];

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/**
 * The buckets of a range in the viewer's local time, oldest first: 24 hours,
 * 7 or 30 days, or 12 months. `offsetMinutes` is the browser's
 * getTimezoneOffset() (UTC minus local), so "today" is the viewer's today.
 */
function buckets(range: UsageRange, now: Date, offsetMinutes: number) {
  const shift = -offsetMinutes * 60_000;
  // A Date whose UTC fields read as local time.
  const local = new Date(now.getTime() + shift);
  const y = local.getUTCFullYear();
  const m = local.getUTCMonth();
  const d = local.getUTCDate();
  const starts: number[] = [];
  if (range === "day") {
    const hour = Date.UTC(y, m, d, local.getUTCHours());
    for (let i = 23; i >= 0; i--) starts.push(hour - i * HOUR);
    starts.push(hour + HOUR);
  } else if (range === "year") {
    for (let i = 11; i >= -1; i--) starts.push(Date.UTC(y, m - i, 1));
  } else {
    const days = range === "week" ? 7 : 30;
    const today = Date.UTC(y, m, d);
    for (let i = days - 1; i >= -1; i--) starts.push(today - i * DAY);
  }
  // Back to real instants; the last start is the end of the range.
  const real = starts.map((s) => s - shift);
  const keyLength = range === "day" ? 13 : range === "year" ? 7 : 10;
  return {
    edges: real,
    keys: starts.slice(0, -1).map((s) => new Date(s).toISOString().slice(0, keyLength)),
  };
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
 * Token use over a range, for the Activity page: a point per bucket, totals
 * against the range before, and splits by AI, job kind and person. Counts
 * and ids only.
 */
export function tokenReport(ctx: Context, range: UsageRange = "week", offsetMinutes = 0, now = new Date()) {
  const { edges, keys } = buckets(range, now, offsetMinutes);
  const start = edges[0]!;
  const end = edges.at(-1)!;
  const previousStart = start - (end - start);
  const runs = ctx.db
    .select()
    .from(agentRun)
    .where(gte(agentRun.startedAt, new Date(previousStart).toISOString()))
    .all();
  const points = keys.map((key) => ({ key, input: 0, output: 0, cached: 0 }));
  const byProvider = new Map<string, Share & { runs: number }>();
  const byKind = new Map<string, Share>();
  const byPerson = new Map<string, Share>();
  // reportedJobs: jobs in runs that reported tokens, for a per-job average that isn't diluted by uncounted runs.
  const totals = {
    input: 0,
    output: 0,
    cached: 0,
    runs: 0,
    unreported: 0,
    jobs: 0,
    reportedJobs: 0,
    costUsd: 0,
    costRuns: 0,
  };
  let previous = 0;
  for (const r of runs) {
    const t = Date.parse(r.startedAt);
    const tokens = r.inputTokens + r.outputTokens;
    if (t < start) {
      previous += tokens;
      continue;
    }
    if (t >= end) continue;
    // The bucket is the last edge at or before the run's start.
    let i = 0;
    while (i + 1 < keys.length && edges[i + 1]! <= t) i++;
    points[i]!.input += r.inputTokens;
    points[i]!.output += r.outputTokens;
    points[i]!.cached += r.cachedTokens;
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
    totals.reportedJobs += r.jobs.length;
    if (r.jobs.length === 0) {
      bump(byKind, "no_job", tokens, 0);
      continue;
    }
    const each = tokens / r.jobs.length;
    for (const j of r.jobs) {
      bump(byKind, j.kind, each, 1);
      bump(byPerson, j.personId ?? "", each, 1);
    }
  }
  return {
    range,
    points,
    totals: { ...totals, tokens: totals.input + totals.output, previousTokens: previous },
    byProvider: [...byProvider]
      .map(([id, s]) => ({ id, tokens: s.tokens, jobs: s.jobs, runs: s.runs }))
      .sort((a, b) => b.tokens - a.tokens),
    byKind: ranked(byKind),
    byPerson: ranked(byPerson),
  };
}

export type TokenReport = ReturnType<typeof tokenReport>;
