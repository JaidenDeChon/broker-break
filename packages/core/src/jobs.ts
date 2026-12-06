import { syncCatalogIfChanged } from "./catalog/sync";
import type { Context } from "./context";
import { PdError } from "./errors";
import type { RunnerOptions } from "./job-common";
import { searchablePeople } from "./job-common";
import { dueOptOuts, issueOptOut, type OptOutJob, type OptOutReport, reportOptOut, type Skip } from "./optouts";
import { dueScans, issueScan, reportScan, type ScanJob, type ScanReport } from "./scans";

/**
 * The job engine. `nextJob` decides what is due and hands out only the data
 * that one job needs; `reportJob` records what the agent did. Any agent that
 * follows this loop behaves the same way.
 */

export {
  fillTemplate,
  LEASE_MINUTES,
  normalizeListingUrl,
  RETRY_AFTER_HOURS,
  type RunnerOptions,
} from "./job-common";
export * from "./optouts";
export * from "./scans";

export const JOB_KINDS = ["optout", "recheck", "scan"] as const;
export type JobKind = (typeof JOB_KINDS)[number];
export type Job = ScanJob | OptOutJob;

export interface NextResult {
  job: Job | null;
  reason?: string;
  /** Work that can't start yet, and what would unblock it. */
  skipped?: Skip[];
  catalogSynced?: boolean;
}

export interface NextOptions extends RunnerOptions {
  personId?: string;
  /** optout, recheck (a scan that checks submitted listings) or scan (sweeps and spot checks). */
  kind?: JobKind;
}

/** Opt-outs first (they're the point), then rechecks, then sweeps. */
export function nextJob(ctx: Context, opts: NextOptions = {}, now = new Date()): NextResult {
  if (opts.kind && !(JOB_KINDS as readonly string[]).includes(opts.kind)) {
    throw new PdError("invalid_kind", `kind is one of ${JOB_KINDS.join(", ")}.`);
  }
  const synced = syncCatalogIfChanged(ctx);
  const skipped: Skip[] = searchablePeople(ctx, opts.personId).unnamed.map((p) => ({
    personId: p.id,
    reason: "no legal name recorded; add one with --legal-name",
  }));
  const wants = (k: JobKind) => !opts.kind || opts.kind === k;
  const extras = () => ({ ...(skipped.length ? { skipped } : {}), ...(synced ? { catalogSynced: true } : {}) });

  if (wants("optout")) {
    const o = dueOptOuts(ctx, opts, now);
    skipped.push(...o.skipped);
    const c = o.due[0];
    if (c) return { job: issueOptOut(ctx, c, now, opts), ...extras() };
  }
  if (wants("recheck") || wants("scan")) {
    const c = dueScans(ctx, opts, now).find((s) => (s.purpose === "recheck" ? wants("recheck") : wants("scan")));
    if (c) return { job: issueScan(ctx, c, now), ...extras() };
  }
  return { job: null, reason: "Nothing is due.", ...extras() };
}

export type Report = ScanReport | OptOutReport;

export function reportJob(ctx: Context, jobId: string, report: Report, now = new Date(), opts: RunnerOptions = {}) {
  if (jobId.startsWith("scn_")) return reportScan(ctx, jobId, report as ScanReport, now, opts);
  if (jobId.startsWith("opt_")) return reportOptOut(ctx, jobId, report as OptOutReport, now, opts);
  throw new PdError("unknown_job", `${jobId} isn't a job id.`);
}

/**
 * How many jobs are due right now, without leasing any or queueing tasks.
 * Lets the scheduler skip starting an agent.
 */
export function countDue(ctx: Context, now = new Date()): number {
  return dueOptOuts(ctx, {}, now, false).due.length + dueScans(ctx, {}, now).length;
}
