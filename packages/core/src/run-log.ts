import { and, asc, count, desc, eq, gt, inArray, lt, max, or } from "drizzle-orm";
import { audit, requirePerson } from "./audit";
import { BOT_CHECK_KINDS, BOT_CHECK_VENDORS, botCheckWords } from "./captcha";
import type { Context } from "./context";
import {
  agentRun,
  agentRunStep,
  type BotCheck,
  broker,
  event,
  type IdentifierKind,
  type RunStepKind,
  removalRequest,
} from "./db/schema";
import { PdError } from "./errors";
import { HOUR, RETRY_AFTER_HOURS } from "./job-common";
import { householdValues, listPeople } from "./people";
import { RUN_LIMIT_MINUTES, RUN_STUCK_MINUTES } from "./run-limits";
import { ClaudeStreamReader, type RunUsage } from "./usage";

/**
 * An agent run's log, written as the run happens, for the dashboard's Runs
 * page: the AI's thinking and messages where its provider shows them, and
 * every tool call with what went in and what came back.
 *
 * What the AI and the tools say can hold a person's details (a name typed
 * into a form, a listing page), so it is sealed. Each step also gets a
 * summary written only from the tool's name and a site's domain, which is
 * safe to show. Without "Show details", the log shows those summaries and the
 * AI's words and tool inputs with every value the household has on file
 * blanked out; tool results stay hidden. "Show details" opens everything and
 * is audited.
 */

const BODY_CONTEXT = "agent_run_step.body";
/** Longest text kept per step. Page snapshots run far longer; the start is enough to follow along. */
const MAX_BODY = { thinking: 20_000, message: 20_000, tool_call: 8_000, tool_result: 8_000, note: 4_000 } as const;
/** Steps of runs older than this are removed; the run itself (its tokens and jobs) stays. */
export const RUN_LOG_DAYS = 30;
/**
 * A run still marked running is shown as cut off (the app restarted mid-run)
 * once its log has been quiet this long, or once it is older than the
 * agent's time limit allows. Both leave time for a run to be ended first.
 */
export const RUN_QUIET_MINUTES = RUN_STUCK_MINUTES + 5;
export const RUN_MAX_MINUTES = RUN_LIMIT_MINUTES + 15;

const clip = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max)}\n… (${text.length - max} more characters not kept)` : text;

/** The tool's own name, without the "mcp__server__" Claude Code puts in front. */
export const bareTool = (name: string) => name.replace(/^mcp__.+?__/, "");

const KIND_WORDS: Record<string, string> = {
  scan: "scan",
  recheck: "recheck",
  opt_out: "opt-out",
  confirm: "confirmation",
  confirm_email: "confirmation",
  discover: "web search",
  watch: "broker watch",
  draft: "draft",
};

/** A site's domain, or null when the text isn't a web address. */
function hostOf(url: unknown): string | null {
  if (typeof url !== "string") return null;
  try {
    const h = new URL(url).hostname.replace(/^www\./, "");
    return /^[a-z0-9.-]+$/i.test(h) ? h : null;
  } catch {
    return null;
  }
}

/**
 * A tool call in plain words, written only from the tool's name, a site's
 * domain and values the tool limits to a fixed list. Never anything the AI
 * typed or a page showed.
 */
export function stepSummary(tool: string, args: Record<string, unknown> = {}): string {
  const n = (v: unknown) => (Array.isArray(v) ? v.length : 0);
  switch (tool) {
    case "next_job":
      return "Asked for the next job";
    case "report_job":
      return typeof args.result === "string" && /^[a-z_]{1,30}$/.test(args.result)
        ? `Reported the job: ${args.result.replaceAll("_", " ")}`
        : "Reported the job";
    case "ask_captcha_model":
      return "Asked the local CAPTCHA model";
    case "wait_for_person":
      return "Waited for you to pass a bot check";
    case "clear_overlays":
      return "Cleared what covered the page";
    case "watch_ad":
      return "Asked to watch an ad that unlocks the page";
    case "status":
      return "Checked the status";
    case "list_tasks":
      return "Looked at the steps waiting on a person";
    case "browser_navigate": {
      const h = hostOf(args.url);
      return h ? `Opened ${h}` : "Opened a page";
    }
    case "browser_navigate_back":
      return "Went back a page";
    case "browser_snapshot":
      return "Read the page";
    case "browser_take_screenshot":
      return "Took a screenshot";
    case "browser_click":
      return "Clicked on the page";
    case "browser_type":
      return args.submit === true ? "Typed into a field and submitted" : "Typed into a field";
    case "browser_fill_form":
      return n(args.fields) === 1 ? "Filled in a form field" : `Filled in ${n(args.fields)} form fields`;
    case "browser_select_option":
      return "Picked an option";
    case "browser_check":
      return "Ticked a box";
    case "browser_uncheck":
      return "Unticked a box";
    case "browser_press_key":
      return typeof args.key === "string" && /^[A-Za-z0-9+]{1,24}$/.test(args.key)
        ? `Pressed ${args.key}`
        : "Pressed a key";
    case "browser_hover":
      return "Pointed at something on the page";
    case "browser_wait_for":
      return "Waited for the page";
    case "browser_handle_dialog":
      return "Answered a pop-up";
    case "browser_tabs":
      return "Switched browser tabs";
    case "browser_close":
      return "Closed the browser";
    case "browser_file_upload":
      return "Uploaded a file";
    default:
      return /^[\w-]{1,64}$/.test(tool) ? `Used ${tool}` : "Used a tool";
  }
}

/** A tool result's text: MCP content blocks, Claude Code's string or block list. */
function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content === undefined ? "" : JSON.stringify(content);
  return content
    .map((c: { type?: string; text?: string }) =>
      c?.type === "text" ? (c.text ?? "") : `[${c?.type ?? "part"} not shown]`,
    )
    .join("\n");
}

/** The id of the job a next_job answer handed out, null for "nothing due", undefined if unreadable. */
function handedOutJob(text: string): string | null | undefined {
  try {
    const r = JSON.parse(text) as { job?: { id?: unknown } | null };
    if (r && "job" in r) return typeof r.job?.id === "string" ? r.job.id : null;
  } catch {}
  return undefined;
}

/**
 * Writes one run's log. Never throws: a log that can't be written must not
 * stop the run, so failures are printed and the run goes on.
 */
export class RunLog {
  private job: string | null = null;
  private tools = new Map<string, string>();
  private writeFailed = false;

  constructor(
    private ctx: Context,
    readonly runId: string,
  ) {}

  private write(
    kind: RunStepKind,
    summary: string,
    body?: string,
    extra: { tool?: string; callId?: string; isError?: boolean } = {},
  ) {
    try {
      this.ctx.db
        .insert(agentRunStep)
        .values({
          runId: this.runId,
          jobId: this.job,
          kind,
          summary,
          tool: extra.tool ?? null,
          callId: extra.callId ?? null,
          isError: extra.isError ?? false,
          bodySealed: body ? this.ctx.vault.seal(clip(body, MAX_BODY[kind]), BODY_CONTEXT) : null,
        })
        .run();
    } catch (e) {
      if (!this.writeFailed) console.error("agent: couldn't write the run log:", (e as Error).message);
      this.writeFailed = true;
    }
  }

  /** Something the app says about the run, like "Stopped by a person". */
  note(summary: string, body?: string) {
    this.write("note", summary, body);
  }

  thinking(text: string) {
    if (text.trim()) this.write("thinking", "Thought it through", text);
  }

  message(text: string) {
    if (text.trim()) this.write("message", "Said", text);
  }

  call(callId: string, name: string, args: unknown) {
    // The name comes from the AI, so one that isn't a plain tool name isn't kept.
    const bare = bareTool(name);
    const tool = /^[\w-]{1,64}$/.test(bare) ? bare : "unknown_tool";
    this.tools.set(callId, tool);
    const a = args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
    this.write("tool_call", stepSummary(tool, a), JSON.stringify(args ?? {}, null, 2), { tool, callId });
  }

  result(callId: string, content: unknown, isError = false) {
    const tool = this.tools.get(callId) ?? "tool";
    const text = resultText(content);
    const failed = isError || text.startsWith("Error:");
    // A job's log runs from the answer that handed it out to the next next_job answer.
    if (tool === "next_job" && !failed) {
      const job = handedOutJob(text);
      if (job !== undefined) this.job = job;
    }
    const summary = failed ? "Failed" : tool === "next_job" ? (this.job ? "Got a job" : "No more jobs") : "Done";
    this.write("tool_result", summary, text, { tool, callId, isError: failed });
  }

  /** The run's tokens so far, so the dashboard can show them while it runs. */
  tokens(usage: RunUsage) {
    if (!usage.reported) return;
    try {
      this.ctx.db
        .update(agentRun)
        .set({ inputTokens: usage.input, cachedTokens: usage.cached, outputTokens: usage.output })
        .where(and(eq(agentRun.id, this.runId), eq(agentRun.outcome, "running")))
        .run();
    } catch {}
  }
}

/**
 * Reads Claude Code's stream into a run log as it arrives. A message can
 * arrive in parts that repeat earlier blocks; each block is logged once.
 */
export function claudeStreamTap(log: RunLog | undefined) {
  if (!log) return new ClaudeStreamReader();
  const seen = new Set<string>();
  const once = (key: string) => !seen.has(key) && Boolean(seen.add(key));
  return new ClaudeStreamReader({
    onUsage: (u) => log.tokens(u),
    onLine: (m) => {
      const blocks = Array.isArray(m.message?.content) ? (m.message.content as Record<string, unknown>[]) : [];
      if (m.type === "assistant") {
        const id = m.message?.id ?? "";
        for (const [n, b] of blocks.entries()) {
          if (b.type === "tool_use" && typeof b.id === "string") {
            if (once(`call:${b.id}`)) log.call(b.id, String(b.name ?? "tool"), b.input);
          } else if (b.type === "thinking" && typeof b.thinking === "string") {
            if (once(`${id}:${n}:t:${b.thinking.length}`)) log.thinking(b.thinking);
          } else if (b.type === "text" && typeof b.text === "string") {
            if (once(`${id}:${n}:x:${b.text.length}`)) log.message(b.text);
          }
        }
      } else if (m.type === "user") {
        for (const b of blocks) {
          if (b.type === "tool_result" && typeof b.tool_use_id === "string" && once(`result:${b.tool_use_id}`)) {
            log.result(b.tool_use_id, b.content, b.is_error === true);
          }
        }
      }
    },
  });
}

/* Stopping a run ---------------------------------------------------------- */

/** Runs going in this process, with how to stop each. A run elsewhere (a host script) can't be stopped here. */
const stoppers = new Map<string, () => void>();

/** Lets a person stop this run from the dashboard. Returns the function to call when the run ends. */
export function onRunStop(runId: string, stop: () => void) {
  stoppers.set(runId, stop);
  return () => stoppers.delete(runId);
}

export function stopRun(ctx: Context, runId: string) {
  requirePerson(ctx.actor, "stop an agent run");
  const stop = stoppers.get(runId);
  if (!stop)
    throw new PdError("run_not_running", "That run isn't going in this app, so it can't be stopped from here.");
  audit(ctx.db, ctx.actor, "agent.stop", "agent_run", runId);
  stop();
  return { stopping: true };
}

/** Removes the logs of runs older than RUN_LOG_DAYS. */
export function pruneRunLogs(ctx: Context, now = new Date()) {
  const before = new Date(now.getTime() - RUN_LOG_DAYS * 86_400_000).toISOString();
  const old = ctx.db.select({ id: agentRun.id }).from(agentRun).where(lt(agentRun.startedAt, before));
  ctx.db.delete(agentRunStep).where(inArray(agentRunStep.runId, old)).run();
}

/* Reading runs ------------------------------------------------------------ */

/**
 * failed: the run itself failed (the agent stopped with an error), or every
 * job it did hit one. mixed: some jobs hit an error and others didn't; the
 * errors are retried, so the run as a whole didn't fail.
 */
export type RunStatus = "running" | "passed" | "attention" | "mixed" | "failed" | "stopped" | "interrupted";
/** untracked: a job from before run logs, whose id wasn't kept, so how it went isn't known here. */
export type JobStatus = "running" | "passed" | "attention" | "failed" | "unfinished" | "untracked";

/** Results that mean a job did what it should; the ones that need a person; the rest failed. */
const PASSED = new Set(["found", "not_found", "submitted", "awaiting_confirmation", "confirmed"]);
const ATTENTION = new Set(["blocked", "needs_human", "refused", "expired"]);

const jobStatus = (result: string | null | undefined): JobStatus =>
  !result ? "unfinished" : PASSED.has(result) ? "passed" : ATTENTION.has(result) ? "attention" : "failed";

type RunRow = typeof agentRun.$inferSelect;

/** Ends that leave work for the next run, through no fault of the jobs done so far. */
const CUT_SHORT: RunRow["outcome"][] = ["timeout", "stuck", "browser_closed"];

function runStatus(r: RunRow, live: boolean, jobs: { status: JobStatus }[]): RunStatus {
  if (r.outcome === "running") return live ? "running" : "interrupted";
  if (r.outcome === "stopped") return "stopped";
  if (r.outcome === "error") return "failed";
  const errors = jobs.filter((j) => j.status === "failed").length;
  if (errors) return errors === jobs.filter((j) => j.status !== "untracked").length ? "failed" : "mixed";
  if (CUT_SHORT.includes(r.outcome) || jobs.some((j) => j.status === "attention" || j.status === "unfinished")) {
    return "attention";
  }
  return "passed";
}

type JobEvents = {
  issuedAt?: string;
  reportedAt?: string;
  result?: string;
  site?: string;
  details?: Record<string, unknown>;
};

/** Each job's handing-out and report, from the audit log. */
function jobEvents(ctx: Context, ids: string[]) {
  const out = new Map<string, JobEvents>();
  if (!ids.length) return out;
  const rows = ctx.db
    .select({ id: event.entityId, action: event.action, at: event.at, details: event.details })
    .from(event)
    .where(and(inArray(event.entityId, ids), or(eq(event.action, "job.issue"), eq(event.action, "job.report"))))
    .orderBy(asc(event.id))
    .all();
  for (const r of rows) {
    const e = out.get(r.id!) ?? {};
    const d = r.details ?? {};
    if (r.action === "job.issue") e.issuedAt = r.at;
    else {
      e.reportedAt = r.at;
      e.result = typeof d.result === "string" ? d.result : undefined;
      e.details = d;
      if (typeof d.site === "string") e.site = d.site;
    }
    out.set(r.id!, e);
  }
  return out;
}

/**
 * What a finished job changed, from its report in the audit log: counts and
 * fixed words only, never a personal value. Null until the job reports.
 */
export type JobOutcome = {
  /** Listings it recorded: new ones, new ones waiting for a person to say whether they're a match, ones seen before. */
  listings: { new: number; toReview: number; seenAgain: number };
  /** Opt-outs this recheck checked on: the listing is gone, or still up. */
  rechecks: { removed: number; stillListed: number };
  /** Steps it left for a person. */
  tasks: number;
  /** Whose bot check stopped it, in words. */
  blockedBy: { who: string; what: string; skipped?: string } | null;
  /** The site showed a reference number for the opt-out. */
  confirmationRef: boolean;
  /** Brokers a watch found that the catalog is missing. */
  newBrokers: number;
  /** When the agent tries again by itself, for a job that was turned away or hit an error. */
  retryAt: string | null;
  /** When the agent checks an opt-out took the listing down; null once it has. */
  recheckAt: string | null;
};

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
const list = (v: unknown) => (Array.isArray(v) ? (v as Record<string, unknown>[]) : []);

function readCheck(v: unknown): BotCheck | null {
  const c = v as Partial<BotCheck> | null | undefined;
  return c &&
    (BOT_CHECK_VENDORS as readonly string[]).includes(c.vendor as string) &&
    (BOT_CHECK_KINDS as readonly string[]).includes(c.kind as string)
    ? (c as BotCheck)
    : null;
}

/**
 * Results the agent tries again by itself after RETRY_AFTER_HOURS: errors and
 * blocked searches. A report that handed the job to a person instead (a
 * blocked opt-out, a link that failed too often) waits on that task; a blocked
 * search is retried even with its "Search by hand" task open.
 */
const retries = (kind: string, result: string, tasks: number) =>
  result === "error"
    ? tasks === 0
    : result === "blocked" &&
      (kind === "scan" || kind === "recheck" || kind === "discover" || kind === "watch" || kind === "draft");

function jobOutcome(kind: string, e: JobEvents, recheckAt: string | null): JobOutcome | null {
  if (!e.result || !e.reportedAt) return null;
  const d = e.details ?? {};
  const listings = list(d.listings);
  const fresh = listings.filter((l) => l.isNew === true);
  const rechecked = list(d.rechecked);
  const check = e.result === "blocked" ? readCheck(d.check) : null;
  return {
    listings: {
      new: fresh.length,
      toReview: fresh.filter((l) => l.status === "needs_human").length,
      seenAgain: listings.length - fresh.length,
    },
    rechecks: {
      removed: rechecked.filter((r) => r.outcome === "removed").length,
      stillListed: rechecked.filter((r) => r.outcome === "still_listed").length,
    },
    tasks: num(d.tasks),
    blockedBy: check ? botCheckWords(check) : null,
    confirmationRef: d.hasRef === true,
    newBrokers: Array.isArray(d.new) ? d.new.length : 0,
    retryAt: retries(kind, e.result, num(d.tasks))
      ? new Date(Date.parse(e.reportedAt) + RETRY_AFTER_HOURS * HOUR).toISOString()
      : null,
    recheckAt: e.result === "submitted" ? recheckAt : null,
  };
}

/** When each run's log last moved. */
function lastSteps(ctx: Context, runIds: string[]) {
  if (!runIds.length) return new Map<string, string>();
  return new Map(
    ctx.db
      .select({ runId: agentRunStep.runId, at: max(agentRunStep.at) })
      .from(agentRunStep)
      .where(inArray(agentRunStep.runId, runIds))
      .groupBy(agentRunStep.runId)
      .all()
      .map((r) => [r.runId, r.at ?? ""]),
  );
}

function describeRuns(ctx: Context, rows: RunRow[], now = Date.now()) {
  const ids = rows.flatMap((r) => r.jobs.map((j) => j.id).filter((id): id is string => Boolean(id)));
  const events = jobEvents(ctx, ids);
  const slugs = [...new Set(rows.flatMap((r) => r.jobs.map((j) => j.broker).filter((b): b is string => Boolean(b))))];
  const brokers = new Map(
    (slugs.length
      ? ctx.db.select({ slug: broker.slug, name: broker.name }).from(broker).where(inArray(broker.slug, slugs)).all()
      : []
    ).map((b) => [b.slug, b.name]),
  );
  const lastStep = lastSteps(
    ctx,
    rows.filter((r) => r.outcome === "running").map((r) => r.id),
  );
  const people = new Map(listPeople(ctx).map((p) => [p.id, p.displayName]));
  const optOuts = rows.flatMap((r) => r.jobs.filter((j) => j.kind === "opt_out" && j.id).map((j) => j.id!));
  const recheckAt = new Map(
    (optOuts.length
      ? ctx.db
          .select({ id: removalRequest.id, dueBy: removalRequest.dueBy, outcome: removalRequest.outcome })
          .from(removalRequest)
          .where(inArray(removalRequest.id, optOuts))
          .all()
      : []
    ).map((q) => [q.id, q.outcome ? null : q.dueBy]),
  );
  return rows.map((r) => {
    const started = Date.parse(r.startedAt);
    const quietSince = Math.max(started, Date.parse(lastStep.get(r.id) ?? r.startedAt));
    const live =
      r.outcome === "running" &&
      now - quietSince <= RUN_QUIET_MINUTES * 60_000 &&
      now - started <= RUN_MAX_MINUTES * 60_000;
    const jobs = r.jobs.map((j, i) => {
      const e = (j.id && events.get(j.id)) || {};
      const last = i === r.jobs.length - 1;
      const site = j.broker ?? e.site ?? null;
      const status: JobStatus = !j.id
        ? "untracked"
        : e.result !== undefined
          ? jobStatus(e.result)
          : live && last
            ? "running"
            : "unfinished";
      return {
        id: j.id ?? null,
        kind: j.kind,
        kindLabel: KIND_WORDS[j.kind] ?? j.kind.replaceAll("_", " "),
        site,
        siteName: site ? (brokers.get(site) ?? site) : null,
        personId: j.personId,
        personName: j.personId ? (people.get(j.personId) ?? null) : null,
        startedAt: e.issuedAt ?? null,
        finishedAt: e.reportedAt ?? null,
        result: e.result ?? null,
        status,
        outcome: jobOutcome(j.kind, e, (j.id && recheckAt.get(j.id)) || null),
      };
    });
    return {
      id: r.id,
      startedAt: r.startedAt,
      finishedAt: r.outcome === "running" ? null : r.finishedAt,
      provider: r.provider,
      model: r.model,
      outcome: r.outcome,
      status: runStatus(r, live, jobs),
      tokens: { input: r.inputTokens, output: r.outputTokens, cached: r.cachedTokens, reported: r.usageReported },
      costUsd: r.costUsd,
      jobs,
    };
  });
}

/** Runs, newest first, each with its number (the first run is #1) and its jobs. Ids and counts only. */
export function listRuns(ctx: Context, opts: { limit?: number } = {}) {
  const limit = Math.min(200, Math.max(1, opts.limit ?? 50));
  const total = ctx.db.select({ n: count() }).from(agentRun).get()?.n ?? 0;
  const rows = ctx.db.select().from(agentRun).orderBy(desc(agentRun.startedAt), desc(agentRun.id)).limit(limit).all();
  return describeRuns(ctx, rows).map((r, i) => ({ ...r, number: total - i }));
}

export type RunSummary = ReturnType<typeof listRuns>[number];

/** The run going now (the newest, if several), or null. */
export function currentRun(ctx: Context) {
  const since = new Date(Date.now() - RUN_MAX_MINUTES * 60_000).toISOString();
  const rows = ctx.db
    .select()
    .from(agentRun)
    .where(and(eq(agentRun.outcome, "running"), gt(agentRun.startedAt, since)))
    .orderBy(desc(agentRun.startedAt))
    .all();
  const described = describeRuns(ctx, rows);
  const i = described.findIndex((r) => r.status === "running");
  return i < 0 ? null : { ...described[i]!, number: runNumber(ctx, rows[i]!) };
}

const runNumber = (ctx: Context, row: RunRow) =>
  ctx.db
    .select({ n: count() })
    .from(agentRun)
    .where(
      or(
        lt(agentRun.startedAt, row.startedAt),
        and(eq(agentRun.startedAt, row.startedAt), lt(agentRun.id, row.id)),
        eq(agentRun.id, row.id),
      ),
    )
    .get()?.n ?? 0;

/** One run, with whether a person can stop it here. */
export function getRun(ctx: Context, id: string) {
  const row = ctx.db.select().from(agentRun).where(eq(agentRun.id, id)).get();
  if (!row) throw new PdError("run_not_found", `No agent run ${id}.`);
  const [r] = describeRuns(ctx, [row]);
  return { ...r!, number: runNumber(ctx, row), canStop: stoppers.has(id) };
}

export type RunDetail = ReturnType<typeof getRun>;

const LABELS: Record<IdentifierKind, string> = {
  name: "[name]",
  alias: "[name]",
  relative: "[name]",
  email: "[email]",
  phone: "[phone]",
  address: "[address]",
  city: "[city]",
  dob: "[birth date]",
};

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/**
 * Not a letter or digit on either side, so "Al" doesn't blank part of "Also".
 * A digit that ends a URL escape (the 0 of "%20") doesn't count.
 */
const whole = (p: string) => `(?<!(?<!%[0-9A-Fa-f])[\\p{L}\\p{N}])${p}(?![\\p{L}\\p{N}])`;
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/** The ways one value might appear in text. */
function patterns(kind: IdentifierKind, value: string): string[] {
  const v = value.trim();
  if (!v) return [];
  const out = [whole(escapeRe(v))];
  const words = (s: string, min: number) =>
    s
      .split(/[\s,]+/)
      .map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""))
      .filter((w) => w.length >= min)
      .map((w) => whole(escapeRe(w)));
  if (kind === "name" || kind === "alias" || kind === "relative") out.push(...words(v, 2));
  if (kind === "email") {
    const local = v.split("@")[0] ?? "";
    if (local.length >= 3) out.push(whole(escapeRe(local)));
  }
  if (kind === "phone") {
    const d = v.replace(/\D/g, "").slice(-10);
    if (d.length >= 7) out.push(whole(`(?:\\+?1\\D{0,3})?\\(?${[...d].join("\\D{0,3}")}`));
  }
  if (kind === "address" || kind === "city") {
    for (const part of v.split(",").map((p) => p.trim())) if (part.length >= 4) out.push(whole(escapeRe(part)));
    // A ZIP code typed into its own field.
    for (const zip of v.match(/\b\d{5}(?:-\d{4})?\b/g) ?? []) out.push(whole(zip.slice(0, 5)));
    // "120 Main St" also as "120 Main Street" or "120 Main".
    const street =
      /^\s*(\d+[A-Za-z]?\s+(?:[NSEW]\.?\s+)?[\p{L}\d]+(?:\s+[\p{L}\d]+)*?)(?:\s+(?:st|street|ave|avenue|rd|road|dr|drive|ln|lane|blvd|boulevard|ct|court|way|pl|place|cir|circle|pkwy|parkway|ter|terrace|trl|trail)\.?)?(?=,|$)/iu.exec(
        v.split(",")[0] ?? "",
      );
    if (street?.[1]) out.push(whole(`${escapeRe(street[1].trim()).replace(/\s+/g, "\\s+")}(?:\\s+\\p{L}+\\.?)?`));
  }
  if (kind === "dob") {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
    if (m) {
      const [, y, mo, d] = m as unknown as [string, string, string, string];
      const nm = Number(mo);
      const nd = Number(d);
      out.push(
        whole(`0?${nm}[/.-]0?${nd}[/.-](?:${y}|${y.slice(2)})`),
        whole(`${y}[/.-]0?${nm}[/.-]0?${nd}`),
        whole(`${MONTHS[nm - 1]}\\.?\\s+${nd}(?:st|nd|rd|th)?,?\\s+${y}`),
        whole(`${MONTHS[nm - 1]!.slice(0, 3)}\\.?\\s+${nd}(?:st|nd|rd|th)?,?\\s+${y}`),
      );
    }
  }
  return out;
}

/**
 * Blanks every value the household has on file out of a text: whole values,
 * each word of a name, a phone number however it's written. Best effort: it
 * can't know a relative's name the household never entered, which is why
 * tool results (whole pages) stay hidden until "Show details".
 */
export function householdRedactor(ctx: Context): (text: string) => string {
  const rules = householdValues(ctx)
    .flatMap(({ kind, value }) => patterns(kind, value).map((p) => ({ p, label: LABELS[kind] })))
    .sort((a, b) => b.p.length - a.p.length);
  const compiled = rules.map((r) => ({ re: new RegExp(r.p, "giu"), label: r.label }));
  return (text) => compiled.reduce((t, r) => t.replace(r.re, r.label), text);
}

/**
 * A run's log after step `after`, oldest first. Without `reveal`, the AI's
 * words and tool inputs come with the household's values blanked out and
 * tool results are left out; with it, everything, and the caller audits it.
 */
export function runSteps(ctx: Context, runId: string, opts: { after?: number; reveal?: boolean; limit?: number } = {}) {
  if (!ctx.db.select({ id: agentRun.id }).from(agentRun).where(eq(agentRun.id, runId)).get()) {
    throw new PdError("run_not_found", `No agent run ${runId}.`);
  }
  const limit = Math.min(1000, Math.max(1, opts.limit ?? 500));
  const rows = ctx.db
    .select()
    .from(agentRunStep)
    .where(and(eq(agentRunStep.runId, runId), gt(agentRunStep.id, opts.after ?? 0)))
    .orderBy(asc(agentRunStep.id))
    .limit(limit)
    .all();
  let redact: ((t: string) => string) | undefined;
  const body = (r: (typeof rows)[number]) => {
    if (!r.bodySealed) return null;
    const text = ctx.vault.open(r.bodySealed, BODY_CONTEXT);
    if (opts.reveal) return text;
    if (r.kind === "tool_result") return null;
    redact ??= householdRedactor(ctx);
    return redact(text);
  };
  return {
    steps: rows.map((r) => ({
      id: r.id,
      at: r.at,
      jobId: r.jobId,
      kind: r.kind,
      tool: r.tool,
      callId: r.callId,
      summary: r.summary,
      isError: r.isError,
      body: body(r),
      /** A body is kept that this view leaves out (a tool result without "Show details"). */
      hidden: Boolean(r.bodySealed) && !opts.reveal && r.kind === "tool_result",
    })),
    more: rows.length === limit,
  };
}

export type RunStep = ReturnType<typeof runSteps>["steps"][number];

/** Audits a "Show details" on a run's log, once per run every ten minutes, since the page asks every few seconds. */
export function auditRunReveal(ctx: Context, runId: string, now = new Date()) {
  const recent = ctx.db
    .select({ at: event.at })
    .from(event)
    .where(and(eq(event.action, "agent_run.reveal"), eq(event.entityId, runId), eq(event.actor, ctx.actor)))
    .orderBy(desc(event.id))
    .get();
  if (recent && now.getTime() - Date.parse(recent.at) < 10 * 60_000) return;
  audit(ctx.db, ctx.actor, "agent_run.reveal", "agent_run", runId);
}
