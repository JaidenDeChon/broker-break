import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { audit } from "../src/audit";
import { type Context, initialize, openContext } from "../src/context";
import { agentRun } from "../src/db/schema";
import {
  addRunJob,
  addUsage,
  claudeCodeUsage,
  emptyUsage,
  finishAgentRun,
  readClaudeStream,
  startAgentRun,
  tokenReport,
} from "../src/usage";
import { tempPaths } from "./helpers";

let paths: ReturnType<typeof tempPaths>;
let ctx: Context;

beforeEach(async () => {
  paths = tempPaths();
  await initialize(paths, { actor: "test" });
  ctx = await openContext(paths, "scheduler");
});
afterEach(() => paths.cleanup());

const NOW = new Date("2026-12-09T19:30:00.000Z"); // 12:30 in Arizona (UTC-7)
const AZ = "America/Phoenix";

/** Inserts a finished run directly, for the report's arithmetic. */
function run(startedAt: string, tokens: { input: number; output: number } | null, extra = {}) {
  ctx.db
    .insert(agentRun)
    .values({
      id: `run_${Math.random()}`,
      startedAt,
      finishedAt: startedAt,
      actor: "openai-agent",
      provider: "openai",
      usageReported: tokens !== null,
      inputTokens: tokens?.input ?? 0,
      outputTokens: tokens?.output ?? 0,
      jobs: [],
      outcome: "ok",
      ...extra,
    })
    .run();
}

describe("usage", () => {
  test("adding turns, and Claude Code's cached tokens counted as input", () => {
    const u = emptyUsage();
    addUsage(u, null);
    expect(u.reported).toBe(false);
    addUsage(u, { input: 10, output: 2, cached: 1 });
    addUsage(u, { input: 5, output: 1, cached: 0 });
    expect(u).toEqual({ input: 15, output: 3, cached: 1, reported: true });
    expect(
      claudeCodeUsage({
        input_tokens: 3,
        cache_creation_input_tokens: 100,
        cache_read_input_tokens: 900,
        output_tokens: 50,
      }),
    ).toEqual({ input: 1003, output: 50, cached: 900 });
    expect(claudeCodeUsage(undefined)).toBeNull();
  });

  test("a run counts the jobs its own server handed out, and a stray job id changes nothing", () => {
    const run = startAgentRun(ctx, { actor: "openai-agent", provider: "openai", model: "gpt-test" });
    const issue = (entity: string, id: string, details: Record<string, unknown>) => {
      audit(ctx.db, "openai-agent", "job.issue", entity, id, details);
      addRunJob(ctx, run, id);
    };
    issue("scan", "scn_1", { personId: "per_a", purpose: "sweep" });
    issue("scan", "scn_2", { personId: "per_a", purpose: "recheck" });
    issue("removal_request", "req_1", { personId: "per_b" });
    issue("web_job", "wch_1", { kind: "watch", personId: null });
    // The same actor taking a job outside the run (a person's own session) isn't the run's.
    audit(ctx.db, "openai-agent", "job.issue", "scan", "scn_3", { personId: "per_b", purpose: "sweep" });
    addRunJob(ctx, run, "scn_unknown");
    // Still running: not in the report yet.
    expect(tokenReport(ctx, "day").totals.runs).toBe(0);
    finishAgentRun(ctx, run, { usage: addUsage(emptyUsage(), { input: 800, output: 200, cached: 0 }), outcome: "ok" });
    expect(() => addRunJob(ctx, run, "scn_1")).toThrow("isn't running");

    const [r] = ctx.db.select().from(agentRun).all();
    expect(r!.jobs).toEqual([
      { id: "scn_1", kind: "scan", personId: "per_a", broker: null },
      { id: "scn_2", kind: "recheck", personId: "per_a", broker: null },
      { id: "req_1", kind: "opt_out", personId: "per_b", broker: null },
      { id: "wch_1", kind: "watch", personId: null, broker: null },
    ]);
    const report = tokenReport(ctx, "day");
    expect(report.totals).toMatchObject({ tokens: 1000, runs: 1, jobs: 4, unreported: 0, jobTokens: 1000 });
    // 1000 tokens over four jobs: 250 each.
    expect(report.byKind).toEqual(
      expect.arrayContaining([
        { id: "scan", tokens: 250, jobs: 1 },
        { id: "opt_out", tokens: 250, jobs: 1 },
      ]),
    );
    expect(report.byPerson).toEqual([
      { id: "per_a", tokens: 500, jobs: 2 },
      { id: "per_b", tokens: 250, jobs: 1 },
      { id: "", tokens: 250, jobs: 1 },
    ]);
  });

  test("a run that reported nothing is counted, but not as tokens; one that never started is dropped", () => {
    const stopped = startAgentRun(ctx, { actor: "custom-agent", provider: "custom" });
    finishAgentRun(ctx, stopped, { usage: emptyUsage(), outcome: "timeout" });
    const broken = startAgentRun(ctx, { actor: "claude-code", provider: "claude" });
    finishAgentRun(ctx, broken, { usage: emptyUsage(), outcome: "error" });
    const report = tokenReport(ctx, "day");
    expect(report.totals).toMatchObject({ tokens: 0, runs: 1, unreported: 1 });
    expect(report.byProvider).toEqual([{ id: "custom", tokens: 0, jobs: 0, runs: 1 }]);
    expect(report.byKind).toEqual([]);
  });

  test("Claude Code's stream: the result's total, else each message once", () => {
    const msg = (id: string, input: number) =>
      JSON.stringify({ type: "assistant", message: { id, usage: { input_tokens: input, output_tokens: 1 } } });
    const partial = [msg("m1", 100), msg("m1", 100), msg("m2", 50), '{"type":"user"}', "not json"].join("\n");
    expect(readClaudeStream(partial)).toEqual({
      usage: { input: 150, output: 2, cached: 0, reported: true },
      result: null,
    });
    const done = `${partial}\n${JSON.stringify({
      type: "result",
      result: "Did 1 job.",
      total_cost_usd: 0.1,
      usage: { input_tokens: 160, output_tokens: 3 },
    })}`;
    const read = readClaudeStream(done);
    expect(read.usage).toEqual({ input: 160, output: 3, cached: 0, reported: true });
    expect(read.result?.total_cost_usd).toBe(0.1);
    expect(readClaudeStream("").usage.reported).toBe(false);
  });

  test("buckets follow the viewer's time zone", () => {
    run("2026-12-09T19:10:00.000Z", { input: 100, output: 10 }); // 12:10 today in Arizona
    run("2026-12-09T06:30:00.000Z", { input: 50, output: 5 }); // 23:30 yesterday in Arizona
    run("2026-12-01T12:00:00.000Z", { input: 7, output: 0 }); // last week
    run("2025-12-20T12:00:00.000Z", { input: 1, output: 0 }); // last year

    const day = tokenReport(ctx, "day", AZ, NOW);
    expect(day.points).toHaveLength(24);
    expect(day.points.at(-1)).toMatchObject({ key: "2026-12-09T12", input: 100, output: 10 });
    expect(day.totals.tokens).toBe(165);

    const week = tokenReport(ctx, "week", AZ, NOW);
    expect(week.points.map((p) => p.key)).toEqual([
      "2026-12-03",
      "2026-12-04",
      "2026-12-05",
      "2026-12-06",
      "2026-12-07",
      "2026-12-08",
      "2026-12-09",
    ]);
    expect(week.points.at(-1)!.input).toBe(100);
    expect(week.points.at(-2)!.input).toBe(50);
    expect(week.totals.previousTokens).toBe(7);

    const year = tokenReport(ctx, "year", AZ, NOW);
    expect(year.points).toHaveLength(12);
    expect(year.points[0]!.key).toBe("2026-01");
    expect(year.points.at(-1)).toMatchObject({ key: "2026-12", input: 157 });
    expect(year.totals.previousTokens).toBe(1);
  });

  test("days stay whole across a daylight saving change", () => {
    const NY = "America/New_York";
    // Clocks went back on Nov 1, 2026. 00:30 EDT on Oct 31 is 04:30Z.
    run("2026-10-31T04:30:00.000Z", { input: 10, output: 0 });
    // 23:30 EST on Nov 3 is 04:30Z on Nov 4.
    run("2026-11-04T04:30:00.000Z", { input: 20, output: 0 });
    const month = tokenReport(ctx, "month", NY, new Date("2026-11-20T17:00:00.000Z"));
    const at = (k: string) => month.points.find((p) => p.key === k)?.input;
    expect(at("2026-10-31")).toBe(10);
    expect(at("2026-11-03")).toBe(20);
    expect(month.points.at(-1)!.key).toBe("2026-11-20");
    // The fall-back day repeats an hour: 24 hours back from 3 AM shows 1 AM once.
    const day = tokenReport(ctx, "day", NY, new Date("2026-11-01T08:30:00.000Z"));
    expect(day.points.filter((p) => p.key === "2026-11-01T01")).toHaveLength(1);
  });

  test("cost adds up only from runs that reported one", () => {
    run("2026-12-09T19:00:00.000Z", { input: 10, output: 1 }, { provider: "claude", costUsd: 0.25 });
    run("2026-12-09T19:05:00.000Z", { input: 10, output: 1 }, { provider: "claude", costUsd: 0.5 });
    run("2026-12-09T19:06:00.000Z", { input: 10, output: 1 });
    const { totals, byProvider } = tokenReport(ctx, "month", AZ, NOW);
    expect(totals.costUsd).toBe(0.75);
    expect(totals.costRuns).toBe(2);
    expect(byProvider.map((p) => p.id)).toEqual(["claude", "openai"]);
  });
});
