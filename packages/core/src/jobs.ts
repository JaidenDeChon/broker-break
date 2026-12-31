import { eq, gt } from "drizzle-orm";
import { autopilotOff } from "./autopilot";
import { adWallPolicy, captchaPolicy } from "./captcha";
import { syncCatalogIfChanged } from "./catalog/sync";
import { dueCompanyForms } from "./company-forms";
import { connectionPause, markTested } from "./connection-block";
import type { Context } from "./context";
import { emailConfirmation, removalRequest, scan } from "./db/schema";
import type { DraftReport } from "./drafts";
import { PdError } from "./errors";
import { expireHandoffs } from "./handoff";
import { type BrokerRow, entryOf, type RunnerOptions, searchablePeople } from "./job-common";
import {
  CONFIRM_REPORT_RESULTS,
  type ConfirmJob,
  type ConfirmReport,
  dueConfirmations,
  issueConfirm,
  queueConfirmFallbacks,
  reportConfirm,
} from "./mail";
import {
  AGENT_RESULTS,
  dueOptOuts,
  issueOptOut,
  type OptOutJob,
  type OptOutReport,
  reportOptOut,
  type Skip,
  sweepJobFiles,
} from "./optouts";
import {
  dueScans,
  issueScan,
  queuePersonRechecks,
  reportScan,
  SCAN_REPORT_RESULTS,
  type ScanJob,
  type ScanReport,
} from "./scans";
import { closeMootTasks } from "./task-sweep";
import {
  type DiscoverJob,
  type DraftJob,
  dueWebJobs,
  issueWebJob,
  queueSetupReminders,
  reportDiscover,
  reportDraft,
  reportWatch,
  type WatchJob,
  type WatchReport,
} from "./web-jobs";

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
export * from "./mail";
export * from "./optouts";
export * from "./scans";
export * from "./web-jobs";

/** Every result an agent may report, for scans and opt-outs. */
export const REPORT_RESULTS = [...new Set([...SCAN_REPORT_RESULTS, ...AGENT_RESULTS, ...CONFIRM_REPORT_RESULTS])];

export const JOB_KINDS = ["optout", "confirm", "recheck", "scan", "discover", "watch", "draft"] as const;
export type JobKind = (typeof JOB_KINDS)[number];
export type Job = ScanJob | OptOutJob | ConfirmJob | DiscoverJob | WatchJob | DraftJob;

export interface NextResult {
  job: Job | null;
  reason?: string;
  /** Work that can't start yet, and what would unblock it. */
  skipped?: Skip[];
  catalogSynced?: boolean;
  /** With a job: how many tries the agent gets at a simple CAPTCHA, and who answers (AGENTS.md rule 3). */
  captcha?: ReturnType<typeof captchaPolicy>;
}

export interface NextOptions extends RunnerOptions {
  personId?: string;
  /**
   * optout, confirm (open an emailed link), recheck (a scan that checks submitted listings),
   * scan (sweeps and spot checks), discover (a web search for a person), watch (look for brokers the catalog
   * is missing) or draft (work out how to opt out of a site outside the catalog).
   */
  kind?: JobKind;
  /**
   * Pace the work: a site the agent was sent to in the last SITE_REST_MINUTES
   * isn't sent again yet, so a household's searches don't reach one site back
   * to back (one of the clearest signs of a bot). Agents' job loops pass it.
   */
  pace?: boolean;
}

/** What a check, or an agent asking for work, hears while everything is off. */
export const SWITCHED_OFF = "Broker Break is switched off, so nothing runs until someone turns it on.";

/** How long a site rests after the agent is sent to it. */
export const SITE_REST_MINUTES = 15;

/** Sites the agent was sent to in the last SITE_REST_MINUTES: scans, opt-outs and confirmation links. */
function restingSites(ctx: Context, now: Date): Set<string> {
  const since = new Date(now.getTime() - SITE_REST_MINUTES * 60_000).toISOString();
  const scans = ctx.db.select({ site: scan.brokerSlug }).from(scan).where(gt(scan.startedAt, since)).all();
  const optOuts = ctx.db
    .select({ site: removalRequest.brokerSlug })
    .from(removalRequest)
    .where(gt(removalRequest.issuedAt, since))
    .all();
  const links = ctx.db
    .select({ site: removalRequest.brokerSlug })
    .from(emailConfirmation)
    .innerJoin(removalRequest, eq(emailConfirmation.requestId, removalRequest.id))
    .where(gt(emailConfirmation.issuedAt, since))
    .all();
  return new Set([...scans, ...optOuts, ...links].map((r) => r.site));
}

/** An opt-out that fills in a form on the site, so its report says whether the site lets this connection in. */
const testsConnection = (b: BrokerRow) => entryOf(b).opt_out.method === "form";

/** Opt-outs first (they're the point), then confirmation links, then rechecks, then sweeps, then web searches. */
export function nextJob(ctx: Context, opts: NextOptions = {}, now = new Date()): NextResult {
  if (opts.kind && !(JOB_KINDS as readonly string[]).includes(opts.kind)) {
    throw new PdError("invalid_kind", `kind is one of ${JOB_KINDS.join(", ")}.`);
  }
  if (autopilotOff(ctx)) return { job: null, reason: SWITCHED_OFF };
  const synced = syncCatalogIfChanged(ctx);
  sweepJobFiles(ctx, now, opts);
  queuePersonRechecks(ctx, now);
  queueConfirmFallbacks(ctx, now);
  queueSetupReminders(ctx, now);
  const skipped: Skip[] = searchablePeople(ctx, opts.personId).unnamed.map((p) => ({
    personId: p.id,
    reason: "no legal name recorded; add one with --legal-name",
  }));
  // Sites keep blocking this connection's address: one test job an hour, on a
  // broker site (only those reports can end the pause), until one lets an agent in.
  const paused = connectionPause(ctx.db, now);
  const onSite = (k: JobKind) => !paused || k === "optout" || k === "scan" || k === "recheck";
  const pauseReason = paused
    ? `Several sites in a row blocked this internet connection, so agents are paused until ${paused.nextTestAt}, when one site is tried as a test. The household has been told.`
    : null;
  const wants = (k: JobKind) => (!opts.kind || opts.kind === k) && onSite(k);
  const restingSet = opts.pace ? restingSites(ctx, now) : null;
  let rested = false;
  const fresh = (c: { broker: { slug: string } }) => {
    const waits = Boolean(restingSet?.has(c.broker.slug));
    rested ||= waits;
    return !waits;
  };
  // With a job goes what the household allows: CAPTCHA tries (AGENTS.md rule 3) and watching ads (rule 13).
  const issued = (job: Job) => {
    if (paused) markTested(ctx.db, now.toISOString());
    return { job, captcha: captchaPolicy(ctx), adWalls: adWallPolicy(ctx), ...extras() };
  };
  const extras = () => ({
    ...(skipped.length ? { skipped } : {}),
    ...(synced ? { catalogSynced: true } : {}),
  });

  if (pauseReason && !paused?.test) return { job: null, reason: pauseReason, ...extras() };
  if (wants("optout")) {
    const o = dueOptOuts(ctx, opts, now, true);
    skipped.push(...o.skipped);
    const c = o.due.find((c) => fresh(c) && (!paused || testsConnection(c.broker)));
    if (c) return issued(issueOptOut(ctx, c, now, opts));
    // Companies' own forms, after what people can see. They say nothing about whether sites let agents in.
    const form = paused ? undefined : dueCompanyForms(ctx, opts, now).find(fresh);
    if (form) return issued(issueOptOut(ctx, form, now, opts));
  }
  if (wants("confirm")) {
    const c = dueConfirmations(ctx, opts, now).find(fresh);
    if (c) return issued(issueConfirm(ctx, c, now));
  }
  if (wants("recheck") || wants("scan")) {
    const c = dueScans(ctx, opts, now).find(
      (s) => (s.purpose === "recheck" ? wants("recheck") : wants("scan")) && fresh(s),
    );
    if (c) return issued(issueScan(ctx, c, now));
  }
  if (wants("discover") || wants("watch") || wants("draft")) {
    const c = dueWebJobs(ctx, opts, now).find((w) => wants(w.kind));
    if (c) return issued(issueWebJob(ctx, c, now));
  }
  return {
    job: null,
    reason: pauseReason
      ? pauseReason
      : rested
        ? `What's left is on sites the agent visited in the last ${SITE_REST_MINUTES} minutes; try again later.`
        : "Nothing is due.",
    ...extras(),
  };
}

export type Report = ScanReport | OptOutReport | ConfirmReport | WatchReport | DraftReport;

export function reportJob(ctx: Context, jobId: string, report: Report, now = new Date(), opts: RunnerOptions = {}) {
  if (jobId.startsWith("scn_") || jobId.startsWith("opt_")) {
    const out = jobId.startsWith("scn_")
      ? reportScan(ctx, jobId, report as ScanReport, now, opts)
      : reportOptOut(ctx, jobId, report as OptOutReport, now, opts);
    // The job is settled: a person asked to take over for it has nothing left to do.
    expireHandoffs(ctx, { job: jobId }, now);
    return out;
  }
  if (jobId.startsWith("cnf_")) return reportConfirm(ctx, jobId, report as ConfirmReport, now);
  if (jobId.startsWith("dsc_")) return reportDiscover(ctx, jobId, report as ScanReport, now, opts);
  if (jobId.startsWith("wch_")) return reportWatch(ctx, jobId, report as WatchReport, now);
  if (jobId.startsWith("drf_")) return reportDraft(ctx, jobId, report as DraftReport, now);
  throw new PdError("unknown_job", `${jobId} isn't a job id.`);
}

/**
 * Creates the tasks for work only a person can do: calls, letters, ID
 * approvals, rechecks behind an account, links nobody could click, one-time setup steps. nextJob does this too; call it on
 * its own when no agent will run (the scheduler, pd task list).
 */
export function queueHumanSteps(ctx: Context, now = new Date()) {
  syncCatalogIfChanged(ctx);
  // First, so a task that stopped mattering doesn't hold up the work below.
  closeMootTasks(ctx, now);
  queuePersonRechecks(ctx, now);
  queueConfirmFallbacks(ctx, now);
  queueSetupReminders(ctx, now);
  expireHandoffs(ctx, {}, now);
  return { skipped: dueOptOuts(ctx, {}, now, true).skipped };
}

/**
 * How many jobs are due right now, without leasing any or queueing tasks.
 * Lets the scheduler skip starting an agent.
 */
export function countDue(ctx: Context, now = new Date()): number {
  if (autopilotOff(ctx)) return 0;
  const paused = connectionPause(ctx.db, now);
  if (paused) {
    // Only the hourly test, and only a job whose report can end the pause.
    if (!paused.test) return 0;
    const tests =
      dueOptOuts(ctx, {}, now, false).due.filter((c) => testsConnection(c.broker)).length +
      dueScans(ctx, {}, now).length;
    return Math.min(1, tests);
  }
  return (
    dueOptOuts(ctx, {}, now, false).due.length +
    dueCompanyForms(ctx, {}, now).length +
    dueConfirmations(ctx, {}, now).length +
    dueScans(ctx, {}, now).length +
    dueWebJobs(ctx, {}, now).length
  );
}
