import { timingSafeEqual } from "node:crypto";
import { audit, requirePerson } from "./audit";
import type { Context } from "./context";
import { PdError } from "./errors";
import { readSecret } from "./secrets";
import { getSetting, setSetting } from "./settings";

/**
 * The Broker Break helper: a small program on the person's own computer,
 * set up once by the installer, that does the few things the app can't do
 * from inside Docker (fetch a new version and rebuild, restart with other
 * settings). It asks the app every few seconds whether a person asked for
 * one of those, runs it and sends back what it printed. It only knows a fixed
 * list of actions, and only a person signed in to the dashboard can ask.
 *
 * Its token is made by the installer in secrets/helper_token and reaches the
 * app as a Compose secret, so only the helper (and whoever can read that
 * folder) can talk to it.
 */

export const HELPER_ACTIONS = ["update"] as const;
export type HelperAction = (typeof HELPER_ACTIONS)[number];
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
}

interface HelperSeen {
  at: string;
  os: HelperOs;
  version: string;
}

const JOB = "helper.job";
const SEEN = "helper.seen";
/** The helper asks every 5 seconds; a little slack for a busy computer. */
const CONNECTED_MS = 45_000;
/** A job the helper took and then went quiet on, e.g. the computer slept or restarted. */
const QUIET_MS = 30 * 60_000;
/** A queued job nobody picked up. */
const UNCLAIMED_MS = 10 * 60_000;
const MAX_LOG = 16_000;
/** How often "the helper is here" is written down, so polling doesn't write every 5 seconds. */
const SEEN_WRITE_MS = 20_000;

/** The token the installer made, or "" before an install that makes one. */
export function helperToken(env: Record<string, string | undefined> = process.env): string {
  return readSecret("helper_token", { fileVar: "PD_HELPER_TOKEN_FILE" }, env);
}

/** Whether a request carries the helper's token. Constant time; no token set up means no. */
export function isHelperToken(given: string | undefined, token = helperToken()): boolean {
  if (!token || !given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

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
    ...job,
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
    job,
  };
}

/** A person asks the helper to do something. One job at a time. */
export function requestHelperJob(ctx: Context, action: HelperAction, now = new Date()): HelperJob {
  requirePerson(ctx.actor, "ask the helper to do something");
  if (!HELPER_ACTIONS.includes(action)) throw new PdError("bad_request", `Unknown helper action "${action}".`);
  const status = helperStatus(ctx, now);
  if (!status.connected) {
    throw new PdError("helper_offline", "The Broker Break helper isn't running on this computer. Set it up first.");
  }
  if (status.job && (status.job.state === "queued" || status.job.state === "running")) {
    throw new PdError("helper_busy", "The helper is still busy with the last thing you asked.");
  }
  const job: HelperJob = { id: crypto.randomUUID(), action, state: "queued", requestedAt: now.toISOString(), log: "" };
  setSetting(ctx.db, JOB, job);
  audit(ctx.db, ctx.actor, "helper.requested", "helper", job.id, { action });
  return job;
}

let lastSeenWrite = 0;

/**
 * The helper checks in. Notes that it's there and hands it the queued job,
 * if any, marking it running.
 */
export function helperCheckIn(
  ctx: Context,
  seen: { os: HelperOs; version: string },
  now = new Date(),
): { job: Pick<HelperJob, "id" | "action"> | null } {
  const before = getSetting<HelperSeen>(ctx.db, SEEN);
  const changed = !before || before.os !== seen.os || before.version !== seen.version;
  if (changed || now.getTime() - lastSeenWrite > SEEN_WRITE_MS) {
    setSetting(ctx.db, SEEN, { at: now.toISOString(), ...seen } satisfies HelperSeen);
    lastSeenWrite = now.getTime();
  }
  const job = current(ctx, now);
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
  const next: HelperJob = {
    ...job,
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
