import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { audit, requirePerson } from "./audit";
import type { Context } from "./context";
import { PdError } from "./errors";
import { HOST_BROWSER_LEASE_MINUTES, MINUTE_MS } from "./run-limits";
import { readSecret } from "./secrets";
import { getSetting, setSetting } from "./settings";
import { isLockedKeyText } from "./vault";

/**
 * The Broker Break helper: a small program on the person's own computer,
 * set up once by the installer, that does the few things the app can't do
 * from inside Docker (fetch a new version and rebuild, restart with other
 * settings). It asks the app every few seconds whether a person asked for
 * one of those, runs it and sends back what it printed. It only knows a fixed
 * list of actions, and only a person signed in to the dashboard can ask.
 *
 * Its token is made by the installer in secrets/helper_token, which only
 * this computer's user can read. The app gets only its SHA-256 (the
 * helper_token_hash Compose secret), so nothing in the container, the agent
 * included, can act as the helper.
 */

/**
 * What the helper can do. update: fetch the newest version and reinstall.
 * apply: write the computer settings below to .env and restart what they
 * change. restart: restart the app. logs: send back the app's recent log.
 * agent-run: run Claude Code on the computer (scripts/host-agent.sh), for
 * "Run the agent on my computer"; only the scheduler asks for that one.
 * browser: open Chrome on the computer for one run (scripts/host-browser.sh),
 * for "Use Chrome on my computer"; only a run asks for that one.
 */
export const HELPER_ACTIONS = ["update", "apply", "restart", "logs", "agent-run", "browser"] as const;
export type HelperAction = (typeof HELPER_ACTIONS)[number];
/** The ones a person asks for with a button. */
export const PERSON_HELPER_ACTIONS = ["update", "apply", "restart", "logs"] as const;
export type PersonHelperAction = (typeof PERSON_HELPER_ACTIONS)[number];
/** Actions a version 1 helper (from PR 183) doesn't know; it learns them by updating once. */
const NEEDS_V2: readonly HelperAction[] = ["apply", "restart", "logs", "agent-run"];
/** The first helper that can open Chrome for a run. */
export const HOST_BROWSER_HELPER_VERSION = 4;
const knows = (version: string | null, action: HelperAction) => {
  const v = Number(version ?? 0);
  if (action === "browser") return v >= HOST_BROWSER_HELPER_VERSION;
  return !NEEDS_V2.includes(action) || v >= 2;
};
export const HELPER_OS = ["mac", "windows", "linux"] as const;
export type HelperOs = (typeof HELPER_OS)[number];

export type HelperJobState = "queued" | "running" | "done" | "failed";
export interface HelperJob {
  id: string;
  action: HelperAction;
  state: HelperJobState;
  requestedAt: string;
  startedAt?: string;
  finishedAt?: string;
  /** The end of what the helper printed, for the dashboard. */
  log: string;
  /** When the helper last sent anything for this job. */
  heardAt?: string;
  /** apply: the lines the helper reads (see hostPlan); browser: its port and time limit. */
  plan?: string;
  /** Who asked: a person, or the scheduler for agent-run, or a run for browser. */
  by?: string;
}

interface HelperSeen {
  at: string;
  os: HelperOs;
  version: string;
  /** The Broker Break folder on the computer, for settings that name it. */
  dir?: string;
}

const JOB = "helper.job";
const SEEN = "helper.seen";
/** The run that has Chrome open on the computer, and when it last said so. Apart from the job, which the helper writes. */
const LEASE = "helper.browser_lease";
type BrowserLease = { job: string; at: string };
/** The helper asks every 5 seconds; a little slack for a busy computer. */
const CONNECTED_MS = 45_000;
/** A job the helper took and then went quiet on, e.g. the computer slept or restarted. */
const QUIET_MS = 30 * 60_000;
/** A queued job nobody picked up. */
const UNCLAIMED_MS = 10 * 60_000;
const MAX_LOG = 16_000;

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** The SHA-256 of the installer's token, in hex, or "" before an install that makes one. */
export function helperTokenHash(env: Record<string, string | undefined> = process.env): string {
  return readSecret("helper_token_hash", { fileVar: "PD_HELPER_TOKEN_HASH_FILE" }, env).toLowerCase();
}

/** Whether a request carries the helper's token. Constant time; no token set up means no. */
export function isHelperToken(given: string | undefined, hash = helperTokenHash()): boolean {
  if (!hash || !given) return false;
  const a = Buffer.from(sha256(given));
  const b = Buffer.from(hash);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Passphrase mode: after a restart nothing opens until someone types the passphrase (on the dashboard). */
export function hasPassphrase(ctx: Context) {
  return existsSync(ctx.paths.keyFile) && isLockedKeyText(readFileSync(ctx.paths.keyFile, "utf8"));
}

const withoutPlan = ({ plan: _, ...job }: HelperJob): HelperJob => job;

/** A job that stopped being heard from ends as failed, so a new one can be asked for. */
function current(ctx: Context, now: Date): HelperJob | null {
  const job = getSetting<HelperJob>(ctx.db, JOB) ?? null;
  if (!job) return null;
  const quiet = now.getTime() - Date.parse(job.heardAt ?? job.startedAt ?? job.requestedAt);
  const tooLong =
    (job.state === "queued" && now.getTime() - Date.parse(job.requestedAt) > UNCLAIMED_MS) ||
    (job.state === "running" && quiet > QUIET_MS);
  if (!tooLong) return job;
  const ended: HelperJob = {
    ...withoutPlan(job),
    state: "failed",
    finishedAt: now.toISOString(),
    log:
      job.state === "queued"
        ? `${job.log}\nThe helper didn't pick this up. Is the computer Broker Break runs on awake?`.trim()
        : `${job.log}\nThe helper stopped answering partway through.`.trim(),
  };
  setSetting(ctx.db, JOB, ended);
  return ended;
}

export interface HelperStatus {
  /** Heard from in the last 45 seconds. */
  connected: boolean;
  /** Ever heard from, on this install. */
  setUp: boolean;
  seenAt: string | null;
  os: HelperOs | null;
  version: string | null;
  /** The Broker Break folder on the computer, when the helper said. */
  dir: string | null;
  /** An older helper that only knows how to update; updating once brings the newer one. */
  outdated: boolean;
  /**
   * The helper can open Chrome on the computer for runs: new enough, and on a
   * Mac or Windows PC, where Docker Desktop lets the container reach it.
   */
  hostBrowser: boolean;
  /** The newest job, finished or not. */
  job: HelperJob | null;
}

export function helperStatus(ctx: Context, now = new Date()): HelperStatus {
  const seen = getSetting<HelperSeen>(ctx.db, SEEN);
  const job = current(ctx, now);
  const heard = Math.max(seen ? Date.parse(seen.at) : 0, job?.heardAt ? Date.parse(job.heardAt) : 0);
  return {
    connected: heard > 0 && now.getTime() - heard < CONNECTED_MS,
    setUp: Boolean(seen),
    seenAt: seen?.at ?? null,
    os: seen?.os ?? null,
    version: seen?.version ?? null,
    dir: seen?.dir ?? null,
    outdated: Boolean(seen) && !knows(seen?.version ?? null, "apply"),
    hostBrowser: Boolean(seen) && seen?.os !== "linux" && knows(seen?.version ?? null, "browser"),
    // The plan can hold a key file (Settings > Passphrase): only the helper reads it, through helperPlan.
    job: job ? withoutPlan(job) : null,
  };
}

/**
 * A new key file restarts the app, and if it was locked the helper's "done"
 * may have come while nobody had unlocked it yet. On start, a running key
 * job whose file is now in place has done its work.
 */
export function settleKeyJob(ctx: Context, now = new Date()) {
  const job = current(ctx, now);
  if (job?.state !== "running" || !job.plan?.startsWith("key ") || !existsSync(ctx.paths.keyFile)) return;
  if (readFileSync(ctx.paths.keyFile, "utf8").trim() !== job.plan.slice(4).trim()) return;
  helperProgress(
    ctx,
    job.id,
    { state: "done", log: `${job.log}\nBroker Break restarted with the new key file.`.trim() },
    now,
  );
}

/** The running job's plan, for the helper. */
export function helperPlan(ctx: Context, id: string, now = new Date()): string {
  const job = current(ctx, now);
  if (!job || job.id !== id || job.state !== "running" || !job.plan) {
    throw new PdError("not_found", "No plan for that job.");
  }
  return job.plan;
}

/** A person asks the helper to do something. One job at a time. */
export function requestHelperJob(
  ctx: Context,
  action: PersonHelperAction,
  now = new Date(),
  extra: { plan?: string } = {},
): HelperJob {
  requirePerson(ctx.actor, "ask the helper to do something");
  if (!(PERSON_HELPER_ACTIONS as readonly string[]).includes(action)) {
    throw new PdError("bad_request", `Unknown helper action "${action}".`);
  }
  return queueJob(ctx, action, now, extra);
}

/**
 * The scheduler asks the helper to run the agent on the computer. Null when
 * the helper can't take it now (not running, or busy), so the run waits for
 * the next tick.
 */
export function requestHostAgentRun(ctx: Context, now = new Date()): HelperJob | null {
  // Not the agent itself: it could otherwise start more runs of itself on the computer.
  if (ctx.actor !== "scheduler") requirePerson(ctx.actor, "run the agent on the computer");
  const status = helperStatus(ctx, now);
  if (!status.connected || status.outdated || status.job?.state === "queued" || status.job?.state === "running") {
    return null;
  }
  return queueJob(ctx, "agent-run", now, {});
}

/**
 * A run asks the helper to open Chrome on the computer, with the DevTools
 * port the run will drive it on and how long it may stay open at most. The
 * helper closes it when the run closes it, or when the time is up. Returns
 * why not, as a sentence for the run's log, when the helper can't now.
 */
export function requestHostBrowser(
  ctx: Context,
  opts: { port: number; minutes: number },
  now = new Date(),
): HelperJob | string {
  // Not an agent: a page that fooled it could otherwise open browsers on the computer.
  if (ctx.actor !== "scheduler") requirePerson(ctx.actor, "open Chrome on the computer");
  if (!Number.isInteger(opts.port) || opts.port < 1024 || opts.port > 65535) {
    throw new PdError("bad_request", "The browser's port must be between 1024 and 65535.");
  }
  const minutes = Math.min(Math.max(Math.ceil(opts.minutes), 1), 600);
  const status = helperStatus(ctx, now);
  if (!status.connected) return "The helper on your computer isn't running.";
  if (status.os === "linux") return "Chrome on your computer works with Docker Desktop on a Mac or Windows PC.";
  if (!status.hostBrowser) return "The helper on your computer is from an older version. Update Broker Break once.";
  if (status.job?.state === "queued" || status.job?.state === "running") {
    return "The helper on your computer was busy with something else.";
  }
  const job = queueJob(ctx, "browser", now, { plan: `port ${opts.port}\nminutes ${minutes}\n` });
  setSetting(ctx.db, LEASE, { job: job.id, at: now.toISOString() } satisfies BrowserLease);
  return job;
}

/**
 * The run that opened Chrome says it's still using it. False once the job is
 * over: Chrome closed, or the helper stopped.
 */
export function keepHostBrowser(ctx: Context, id: string, now = new Date()): boolean {
  const job = current(ctx, now);
  if (job?.id !== id || (job.state !== "queued" && job.state !== "running")) return false;
  setSetting(ctx.db, LEASE, { job: id, at: now.toISOString() } satisfies BrowserLease);
  return true;
}

/** Whether the run that opened Chrome is gone: it crashed, or the app restarted partway through it. */
function browserLeft(ctx: Context, job: HelperJob, now: Date): boolean {
  if (job.action !== "browser") return false;
  const lease = getSetting<BrowserLease>(ctx.db, LEASE);
  return lease?.job !== job.id || now.getTime() - Date.parse(lease.at) > HOST_BROWSER_LEASE_MINUTES * MINUTE_MS;
}

/**
 * A run gave up waiting for Chrome. The job ends: one the helper hasn't
 * taken never opens Chrome, and when the helper next reports on one it has,
 * it reads that the job ended and closes Chrome.
 */
export function dropHostBrowser(ctx: Context, id: string, why: string, now = new Date()) {
  const job = current(ctx, now);
  if (job?.id !== id || job.action !== "browser" || (job.state !== "queued" && job.state !== "running")) return;
  const log = `${job.log}\n${why}`.trim();
  setSetting(ctx.db, JOB, { ...withoutPlan(job), state: "failed", finishedAt: now.toISOString(), log });
  audit(ctx.db, ctx.actor, "helper.failed", "helper", id, { action: job.action });
}

function queueJob(ctx: Context, action: HelperAction, now: Date, extra: { plan?: string }): HelperJob {
  const status = helperStatus(ctx, now);
  if (!status.connected) {
    throw new PdError("helper_offline", "The Broker Break helper isn't running on this computer. Set it up first.");
  }
  if (status.job && (status.job.state === "queued" || status.job.state === "running")) {
    throw new PdError(
      "helper_busy",
      status.job.action === "agent-run"
        ? "The helper is running the agent on this computer. Try again when that run ends."
        : status.job.action === "browser"
          ? "The helper has Chrome open for a run on this computer. Try again when that run ends."
          : "The helper is still busy with the last thing you asked.",
    );
  }
  if (!knows(status.version, action)) {
    throw new PdError(
      "helper_outdated",
      "The helper on this computer is from an older version. Update Broker Break once under Settings > Updates; the new helper can do this.",
    );
  }
  const job: HelperJob = {
    id: crypto.randomUUID(),
    action,
    state: "queued",
    requestedAt: now.toISOString(),
    log: "",
    by: ctx.actor,
    ...extra,
  };
  setSetting(ctx.db, JOB, job);
  audit(ctx.db, ctx.actor, "helper.requested", "helper", job.id, { action });
  // The plan can hold a key file: it goes to the helper only, never back to the browser.
  return withoutPlan(job);
}

/**
 * The helper checks in. Notes that it's there and hands it the queued job,
 * if any, marking it running. It only checks in between jobs, so a job
 * still running means the helper restarted partway through.
 */
export function helperCheckIn(
  ctx: Context,
  seen: { os: HelperOs; version: string; dir?: string },
  now = new Date(),
): { job: Pick<HelperJob, "id" | "action"> | null } {
  setSetting(ctx.db, SEEN, { at: now.toISOString(), ...seen } satisfies HelperSeen);
  const job = current(ctx, now);
  if (job?.state === "running") {
    const log = `${job.log}\nThe helper restarted before it finished (the computer may have restarted or slept).`;
    setSetting(ctx.db, JOB, { ...withoutPlan(job), state: "failed", finishedAt: now.toISOString(), log: log.trim() });
    return { job: null };
  }
  if (job?.state !== "queued") return { job: null };
  setSetting(ctx.db, JOB, { ...job, state: "running", startedAt: now.toISOString(), heardAt: now.toISOString() });
  audit(ctx.db, "helper", "helper.started", "helper", job.id, { action: job.action });
  return { job: { id: job.id, action: job.action } };
}

/** The helper sends what its job printed so far, and whether it finished. */
export function helperProgress(
  ctx: Context,
  id: string,
  update: { state: "running" | "done" | "failed"; log: string },
  now = new Date(),
): HelperJob {
  const job = getSetting<HelperJob>(ctx.db, JOB);
  if (!job || job.id !== id) throw new PdError("not_found", "No such helper job.");
  if (job.state === "done" || job.state === "failed") return job;
  if (update.state === "running" && browserLeft(ctx, job, now)) {
    // The helper reads that its job is over, and closes Chrome.
    setSetting(ctx.db, JOB, { ...job, log: update.log.slice(-MAX_LOG), heardAt: now.toISOString() });
    dropHostBrowser(ctx, id, "The run that opened Chrome ended without closing it, so Chrome was closed.", now);
    return getSetting<HelperJob>(ctx.db, JOB) ?? job;
  }
  const next: HelperJob = {
    // A finished job's plan isn't needed again, so a key in it isn't kept.
    ...(update.state === "running" ? job : withoutPlan(job)),
    state: update.state,
    log: update.log.slice(-MAX_LOG),
    heardAt: now.toISOString(),
    ...(update.state === "running" ? {} : { finishedAt: now.toISOString() }),
  };
  setSetting(ctx.db, JOB, next);
  if (update.state !== "running")
    audit(ctx.db, "helper", `helper.${update.state}`, "helper", id, { action: job.action });
  return next;
}
