import { describe, expect, test } from "bun:test";
import type { RunDetail, Task } from "../src/lib/api";
import { byUrgency, jobChips, runTasks, runTotals, tally, verdict, when } from "../src/lib/run-results";

type Job = RunDetail["jobs"][number];
const outcome = (o: Partial<NonNullable<Job["outcome"]>> = {}): NonNullable<Job["outcome"]> => ({
  listings: { new: 0, toReview: 0, seenAgain: 0 },
  rechecks: { removed: 0, stillListed: 0 },
  tasks: 0,
  blockedBy: null,
  confirmationRef: false,
  newBrokers: 0,
  retryAt: null,
  recheckAt: null,
  ...o,
});
let n = 0;
const job = (j: Partial<Job>): Job => ({
  id: `scn_${n++}`,
  kind: "scan",
  kindLabel: "scan",
  site: "spokeo",
  siteName: "Spokeo",
  personId: "per_a",
  personName: "Jane",
  startedAt: "2026-12-10T10:00:00.000Z",
  finishedAt: "2026-12-10T10:01:00.000Z",
  result: "not_found",
  status: "passed",
  outcome: outcome(),
  ...j,
});
const run = (jobs: Job[], r: Partial<RunDetail> = {}): RunDetail =>
  ({
    id: "run_a",
    number: 7,
    startedAt: "2026-12-10T10:00:00.000Z",
    finishedAt: "2026-12-10T10:07:00.000Z",
    provider: "claude",
    model: null,
    outcome: "ok",
    status: "passed",
    tokens: { input: 0, output: 0, cached: 0, reported: true },
    costUsd: null,
    canStop: false,
    jobs,
    ...r,
  }) as RunDetail;

const retryAt = "2026-12-11T10:05:00.000Z";
const now = Date.parse("2026-12-10T12:00:00.000Z");

describe("run results", () => {
  test("a run that was ended early says how, whatever its jobs came to", () => {
    const stuck = { outcome: "stuck", status: "attention" } as const;
    expect(verdict(run([job({ status: "unfinished", result: null, outcome: null })], stuck), now).title).toContain(
      "stuck",
    );
    expect(verdict(run([], { outcome: "browser_closed", status: "attention" }), now).title).toBe("Chrome was closed");
    const mixed = run([job({}), job({ result: "error", status: "failed" })], { outcome: "stuck", status: "mixed" });
    expect(verdict(mixed, now).why).toStartWith("Got stuck, so it was ended. ");
  });

  test("a run with an error among other results is mixed: which job, and that it retries on its own", () => {
    const r = run(
      [
        job({}),
        job({ result: "blocked", status: "attention", outcome: outcome({ tasks: 1, retryAt }) }),
        job({ result: "error", status: "failed", outcome: outcome({ retryAt }) }),
      ],
      { status: "mixed" },
    );
    const v = verdict(r, now);
    expect(v.title).toBe("1 of 3 jobs went through");
    expect(v.why).toBe(`1 scan hit an error. It retries on its own ${when(retryAt)}. 1 scan needs a look.`);
    expect(tally(r)).toEqual({ passed: 1, attention: 1, failed: 1, unfinished: 0 });
    expect(byUrgency(r.jobs).map((j) => j.status)).toEqual(["failed", "attention", "passed"]);
  });

  test("an agent error with no failed job says the agent stopped", () => {
    expect(verdict(run([], { status: "failed", outcome: "error" })).title).toBe("The agent stopped with an error");
  });

  test("chips say what each job did in a few words", () => {
    const found = job({
      result: "found",
      outcome: outcome({ listings: { new: 2, toReview: 1, seenAgain: 0 }, tasks: 1 }),
    });
    expect(jobChips(found).map((c) => c.text)).toEqual(["2 new listings", "1 to check", "1 step for you"]);
    const blocked = job({
      result: "blocked",
      status: "attention",
      outcome: outcome({ blockedBy: { who: "Cloudflare", what: "a checkbox" }, retryAt }),
    });
    expect(jobChips(blocked, now).map((c) => c.kind)).toEqual(["blocked", "retry"]);
    // Once the date has passed, an old run doesn't promise it.
    expect(jobChips(blocked, Date.parse(retryAt) + 1).map((c) => c.kind)).toEqual(["blocked"]);
    expect(
      verdict(
        run([job({ result: "error", status: "failed", outcome: outcome({ retryAt }) })], { status: "failed" }),
        Date.parse(retryAt) + 1,
      ).why,
    ).toBe("Nothing went through this run.");
    expect(jobChips(job({ kind: "watch", result: "found", outcome: outcome({ newBrokers: 0 }) }))[0]!.text).toBe(
      "No new sites",
    );
    expect(jobChips(blocked)[0]!.text).toBe("Blocked: Cloudflare");
    const sent = job({ kind: "opt_out", result: "submitted", outcome: outcome({ confirmationRef: true }) });
    expect(jobChips(sent).map((c) => c.kind)).toEqual(["sent", "ref"]);
    expect(jobChips(job({ result: null, status: "unfinished", outcome: null }))[0]!.text).toBe("Didn't finish");
  });

  test("totals count what changed", () => {
    const r = run([
      job({ result: "found", outcome: outcome({ listings: { new: 2, toReview: 1, seenAgain: 1 } }) }),
      job({ kind: "opt_out", result: "awaiting_confirmation" }),
      job({ outcome: outcome({ rechecks: { removed: 1, stillListed: 1 } }) }),
    ]);
    expect(runTotals(r)).toMatchObject({ newListings: 2, toReview: 1, sent: 1, gone: 1, stillUp: 1 });
  });

  test("only open tasks this run made for its jobs are listed", () => {
    const r = run([job({ id: "scn_x", site: "spokeo", personId: "per_a" })]);
    const t = (x: Partial<Task>) =>
      ({
        id: "t",
        kind: "search",
        personId: "per_a",
        brokerSlug: "spokeo",
        createdAt: "2026-12-10T10:03:00.000Z",
        doneAt: null,
        jobId: null,
        requestId: null,
        ...x,
      }) as Task;
    const tasks = [
      t({ id: "mine" }),
      t({ id: "done", doneAt: "2026-12-10T11:00:00.000Z" }),
      t({ id: "older", createdAt: "2026-12-01T10:00:00.000Z" }),
      t({ id: "other", brokerSlug: "whitepages" }),
      t({ id: "by_job", brokerSlug: null, personId: null, jobId: "scn_x" }),
      t({ id: "household", kind: "setup", brokerSlug: null, personId: null }),
      t({ id: "new_site", kind: "new_broker", brokerSlug: "fresh-lookup", personId: null }),
    ];
    expect(runTasks(r, tasks).map((x) => x.id)).toEqual(["mine", "by_job"]);
    // A watch without a person or a site: only the new sites it found are its own.
    const watch = run([
      job({ kind: "watch", site: null, personId: null, result: "found", outcome: outcome({ newBrokers: 1 }) }),
    ]);
    expect(runTasks(watch, tasks).map((x) => x.id)).toEqual(["new_site"]);
  });
});
