import type { RunDetail, Task } from "./api";

/**
 * A finished run's results, for the results panel on its page: the run's
 * verdict, what it changed, and each job's outcome as short chips. Words are
 * kept to a few per item; the panel draws the rest.
 */

export type Job = RunDetail["jobs"][number];
/** Colors from the board's lanes, so a chip means the same thing everywhere. */
export type Tone = "removed" | "found" | "submitted" | "needs" | "failed" | "muted";
export type Chip = { tone: Tone; text: string; kind: ChipKind };
export type ChipKind =
  | "listing"
  | "clear"
  | "review"
  | "gone"
  | "still"
  | "sent"
  | "waiting"
  | "ref"
  | "blocked"
  | "error"
  | "task"
  | "retry"
  | "recheck"
  | "broker"
  | "draft"
  | "unfinished";

/** A date still to come. Old runs don't promise what has already happened. */
const ahead = (iso: string | null | undefined, now: number): iso is string => Boolean(iso) && Date.parse(iso!) > now;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "Dec 11, 3:04 PM". */
export const when = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

/** One job's outcome as chips, most important first. Retry and recheck dates show until they pass. */
export function jobChips(j: Job, now = Date.now()): Chip[] {
  const o = j.outcome;
  if (j.status === "untracked") return [];
  if (!o || !j.result) return [{ tone: "muted", text: "Didn't finish", kind: "unfinished" }];
  const out: Chip[] = [];
  const add = (tone: Tone, kind: ChipKind, text: string) => out.push({ tone, kind, text });
  switch (j.result) {
    case "found":
      if (j.kind === "watch") {
        if (o.newBrokers) add("found", "broker", plural(o.newBrokers, "new site"));
        else add("removed", "clear", "No new sites");
      } else if (j.kind === "draft") add("found", "draft", "Opt-out drafted");
      else {
        if (o.listings.new) add("found", "listing", plural(o.listings.new, "new listing"));
        if (o.listings.seenAgain) add("muted", "listing", `${o.listings.seenAgain} already known`);
        if (o.listings.toReview) add("needs", "review", `${o.listings.toReview} to check`);
      }
      break;
    case "not_found":
      add(
        "removed",
        "clear",
        j.kind === "watch" ? "No new sites" : j.kind === "draft" ? "No opt-out found" : "Not listed",
      );
      break;
    case "submitted":
      add("submitted", "sent", "Opt-out sent");
      break;
    case "awaiting_confirmation":
      add("submitted", "sent", "Opt-out sent");
      add("muted", "waiting", "Waiting on email link");
      break;
    case "confirmed":
      add("submitted", "sent", "Link clicked");
      break;
    case "blocked":
      add(
        "needs",
        "blocked",
        o.blockedBy?.skipped
          ? `Skipped: ${o.blockedBy.skipped}`
          : o.blockedBy
            ? `Blocked: ${o.blockedBy.who}`
            : "Blocked by the site",
      );
      break;
    case "needs_human":
      add("needs", "blocked", "Needs a person");
      break;
    case "refused":
      add("failed", "error", "Site refused");
      break;
    case "expired":
      add("needs", "error", "Link expired");
      break;
    default:
      add("failed", "error", "Error");
  }
  if (o.rechecks.removed) add("removed", "gone", `${o.rechecks.removed} gone`);
  if (o.rechecks.stillListed) add("needs", "still", `${o.rechecks.stillListed} still up`);
  if (o.confirmationRef) add("muted", "ref", "Ref # saved");
  if (o.tasks) add("needs", "task", `${plural(o.tasks, "step")} for you`);
  if (ahead(o.retryAt, now)) add("muted", "retry", `Retries ${when(o.retryAt)}`);
  if (ahead(o.recheckAt, now)) add("muted", "recheck", `Checks it's gone ${when(o.recheckAt)}`);
  return out;
}

/** What the run changed, as counts for the tiles. */
export function runTotals(run: RunDetail, now = Date.now()) {
  const t = { newListings: 0, toReview: 0, sent: 0, gone: 0, stillUp: 0, newSites: 0, retrying: 0 };
  for (const j of run.jobs) {
    const o = j.outcome;
    if (!o) continue;
    if (j.kind !== "watch") t.newListings += o.listings.new;
    t.toReview += o.listings.toReview;
    if (j.result === "submitted" || j.result === "awaiting_confirmation") t.sent += 1;
    t.gone += o.rechecks.removed;
    t.stillUp += o.rechecks.stillListed;
    t.newSites += o.newBrokers;
    if (ahead(o.retryAt, now)) t.retrying += 1;
  }
  return t;
}

/** How many jobs ended each way. Jobs from before run logs aren't counted: how they went isn't known here. */
export function tally(run: RunDetail) {
  const n = { passed: 0, attention: 0, failed: 0, unfinished: 0 };
  for (const j of run.jobs) {
    if (j.status === "passed" || j.status === "attention" || j.status === "failed") n[j.status] += 1;
    else if (j.status !== "untracked") n.unfinished += 1;
  }
  return n;
}

/** A run whose results can be shown: one with no jobs, or with a job tracked from start to report. */
export const hasResults = (run: RunDetail) => run.jobs.length === 0 || run.jobs.some((j) => j.status !== "untracked");

const retries = (n: number, at: string) =>
  `${n === 1 ? "It retries" : "They retry"} on ${n === 1 ? "its" : "their"} own ${when(at)}.`;

/** Runs that ended before the agent was done, with work left for the next one: the headline and why. */
const CUT_SHORT: Partial<Record<RunDetail["outcome"], { title: string; why: string }>> = {
  timeout: { title: "Ran out of time", why: "What's left goes in the next run." },
  stuck: {
    title: "Got stuck, so it was ended",
    why: "Nothing happened for a while: a page or the AI stopped answering. The browser was closed, and what's left goes in the next run.",
  },
  browser_closed: {
    title: "Chrome was closed",
    why: "Its window on your computer closed before the run was done, or the computer slept. What's left goes in the next run.",
  },
};

/** The run's verdict: a headline of a few words and, where it helps, why. */
export function verdict(run: RunDetail, now = Date.now()): { title: string; why: string | null } {
  const n = tally(run);
  const retry = run.jobs
    .filter((j) => j.status === "failed")
    .map((j) => j.outcome?.retryAt)
    .filter((r) => ahead(r, now))
    .sort()[0];
  const kinds = (status: Job["status"]) => {
    const js = run.jobs.filter((j) => j.status === status);
    const labels = [...new Set(js.map((j) => j.kindLabel))];
    return labels.length === 1 ? plural(js.length, labels[0]!) : plural(js.length, "job");
  };
  // Each a sentence, or nothing when it doesn't apply.
  const needLook = n.attention ? ` ${kinds("attention")} need${n.attention === 1 ? "s" : ""} a look.` : "";
  const unfinished = n.unfinished ? ` ${plural(n.unfinished, "job")} didn't finish and go in the next run.` : "";
  const cutShort = CUT_SHORT[run.outcome];
  const early = cutShort ? `${cutShort.title}. ` : "";
  switch (run.status) {
    case "failed":
      if (run.outcome === "error" || !n.failed)
        return {
          title: "The agent stopped with an error",
          why: "It couldn't keep going. The next run picks up what's left.",
        };
      return {
        title: `Every job hit an error`,
        why: `${early}Nothing went through this run.${retry ? ` ${retries(n.failed, retry)}` : ""}`,
      };
    case "mixed":
      return {
        title: `${n.passed} of ${plural(n.passed + n.attention + n.failed + n.unfinished, "job")} went through`,
        why: `${early}${kinds("failed")} hit an error.${retry ? ` ${retries(n.failed, retry)}` : ""}${needLook}${unfinished}`,
      };
    case "attention":
      if (cutShort) return cutShort;
      if (n.attention)
        return {
          title: `${kinds("attention")} need${n.attention === 1 ? "s" : ""} a look`,
          why: `A site stopped the agent or asked for a person.${unfinished}`,
        };
      return { title: `${kinds("unfinished")} didn't finish`, why: "They go in the next run." };
    case "stopped":
      return { title: "Stopped by a person", why: n.unfinished ? "What's left goes in the next run." : null };
    case "interrupted":
      return { title: "Cut off", why: "The app restarted mid-run. What's left goes in the next run." };
    case "running":
      return { title: "Still going", why: null };
    default:
      return {
        title: run.jobs.length ? `All ${plural(run.jobs.length, "job")} went through` : "Nothing was due",
        why: null,
      };
  }
}

/**
 * The open steps this run left for a person: made while it ran (or just
 * after, as its last report was written), for a job in it.
 */
export function runTasks(run: RunDetail, tasks: Task[]): Task[] {
  const from = Date.parse(run.startedAt);
  const to = Date.parse(run.finishedAt ?? new Date().toISOString()) + 60_000;
  const ids = new Set(run.jobs.map((j) => j.id).filter(Boolean));
  const targets = new Set(run.jobs.filter((j) => j.personId && j.site).map((j) => `${j.personId}|${j.site}`));
  // A watch's new sites are each asked about once, for no one person.
  const watched = run.jobs.some((j) => j.kind === "watch" && j.outcome?.newBrokers);
  return tasks.filter((t) => {
    if (t.doneAt) return false;
    const at = Date.parse(t.createdAt);
    if (at < from || at > to) return false;
    return (
      (t.jobId && ids.has(t.jobId)) ||
      (t.requestId && ids.has(t.requestId)) ||
      (watched && t.kind === "new_broker") ||
      targets.has(`${t.personId}|${t.brokerSlug}`)
    );
  });
}

/** Errors first, then jobs that need a look, then the rest, as the run went. */
export const byUrgency = (jobs: Job[]) => {
  const rank = { failed: 0, attention: 1, unfinished: 2, running: 3, passed: 4, untracked: 5 } as const;
  return jobs
    .map((j, i) => ({ j, i }))
    .sort((a, b) => rank[a.j.status] - rank[b.j.status] || a.i - b.i)
    .map((x) => x.j);
};
