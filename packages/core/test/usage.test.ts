import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { audit } from "../src/audit";
import { type Context, initialize, openContext } from "../src/context";
import { agentRun } from "../src/db/schema";
import { addUsage, claudeCodeUsage, emptyUsage, recordAgentRun, tokenReport } from "../src/usage";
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
const AZ = 420;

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

  test("a run takes the jobs its actor was given while it ran", () => {
    const start = new Date(Date.now() - 1000);
    audit(ctx.db, "openai-agent", "job.issue", "scan", "scn_1", { personId: "per_a", purpose: "sweep" });
    audit(ctx.db, "openai-agent", "job.issue", "scan", "scn_2", { personId: "per_a", purpose: "recheck" });
    audit(ctx.db, "openai-agent", "job.issue", "removal_request", "req_1", { personId: "per_b" });
    audit(ctx.db, "openai-agent", "job.issue", "web_job", "wch_1", { kind: "watch", personId: null });
    // Another agent's job isn't this run's.
    audit(ctx.db, "claude-code", "job.issue", "scan", "scn_3", { personId: "per_b", purpose: "sweep" });
    const usage = addUsage(emptyUsage(), { input: 800, output: 200, cached: 0 });
    recordAgentRun(ctx, {
      startedAt: start,
      finishedAt: new Date(Date.now() + 1000),
      actor: "openai-agent",
      provider: "openai",
      model: "gpt-test",
      usage,
      outcome: "ok",
    });
    const [r] = ctx.db.select().from(agentRun).all();
    expect(r!.jobs).toEqual([
      { kind: "scan", personId: "per_a" },
      { kind: "recheck", personId: "per_a" },
      { kind: "opt_out", personId: "per_b" },
      { kind: "watch", personId: null },
    ]);
    const report = tokenReport(ctx, "day");
    expect(report.totals).toMatchObject({ tokens: 1000, runs: 1, jobs: 4, unreported: 0 });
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

  test("a run that reported nothing is counted, but not as tokens", () => {
    recordAgentRun(ctx, {
      startedAt: new Date(Date.now() - 1000),
      finishedAt: new Date(),
      actor: "compatible-agent",
      provider: "compatible",
      usage: emptyUsage(),
      outcome: "timeout",
    });
    const report = tokenReport(ctx, "day");
    expect(report.totals).toMatchObject({ tokens: 0, runs: 1, unreported: 1 });
    expect(report.byProvider).toEqual([{ id: "compatible", tokens: 0, jobs: 0, runs: 1 }]);
    expect(report.byKind).toEqual([]);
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
