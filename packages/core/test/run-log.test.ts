import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { audit } from "../src/audit";
import { type Context, initialize, openContext } from "../src/context";
import { agentRun, agentRunStep, event } from "../src/db/schema";
import { addPerson } from "../src/people";
import {
  auditRunReveal,
  claudeStreamTap,
  currentRun,
  getRun,
  householdRedactor,
  listRuns,
  onRunStop,
  pruneRunLogs,
  RunLog,
  runSteps,
  stepSummary,
  stopRun,
} from "../src/run-log";
import { addRunJob, emptyUsage, finishAgentRun, startAgentRun, tokenReport } from "../src/usage";
import { tempPaths } from "./helpers";

let paths: ReturnType<typeof tempPaths>;
let ctx: Context;

beforeEach(async () => {
  paths = tempPaths();
  await initialize(paths, { actor: "test" });
  ctx = await openContext(paths, "scheduler");
});
afterEach(() => paths.cleanup());

const jane = () =>
  addPerson(ctx, {
    displayName: "Jane",
    jurisdiction: "AZ",
    consent: true,
    identifiers: [
      { kind: "name", value: "Jane Q Example" },
      { kind: "phone", value: "602-555-0142" },
      { kind: "email", value: "jane@example.com" },
      { kind: "city", value: "Phoenix, AZ" },
      { kind: "address", value: "120 Main St, Phoenix, AZ 85001" },
      { kind: "dob", value: "1990-04-07" },
    ],
  });

describe("run log", () => {
  test("summaries say what a tool did from its name and a domain, never what was typed", () => {
    expect(stepSummary("browser_navigate", { url: "https://www.spokeo.com/Jane-Example/Phoenix" })).toBe(
      "Opened spokeo.com",
    );
    expect(stepSummary("browser_type", { text: "Jane Example", element: "Name field" })).toBe("Typed into a field");
    expect(stepSummary("browser_click", { element: "Jane Example, 36, Phoenix" })).toBe("Clicked on the page");
    expect(stepSummary("report_job", { result: "not_found" })).toBe("Reported the job: not found");
    expect(stepSummary("report_job", { result: "Jane Example" })).toBe("Reported the job");
    expect(stepSummary("browser_press_key", { key: "Jane Example" })).toBe("Pressed a key");
    expect(stepSummary("browser_fill_form", { fields: [{}, {}] })).toBe("Filled in 2 form fields");
    expect(stepSummary("evil tool")).toBe("Used a tool");
  });

  test("the household's values are blanked out however they're written", () => {
    jane();
    const redact = householdRedactor(ctx);
    expect(
      redact(
        "Searching for Jane Example (jane@example.com), (602) 555-0142, born 4/7/1990 in Phoenix. Also Q. Janet stays.",
      ),
    ).toBe("Searching for [name] [name] ([email]), [phone], born [birth date] in [city]. Also Q. Janet stays.");
    expect(redact("https://site.test/jane-example")).toBe("https://site.test/[name]-[name]");
    expect(redact("?name=Jane%20Example&age=36")).toBe("?name=[name]%20[name]&age=36");
    expect(redact('{"zip": "85001", "street": "120 Main Street", "born": "04/07/90"}')).toBe(
      '{"zip": "[address]", "street": "[address]", "born": "[birth date]"}',
    );
    expect(redact("Unit 1200 on Main")).toBe("Unit 1200 on Main");
  });

  test("Claude Code's stream becomes a log, each job's steps under it, with live tokens", () => {
    const p = jane();
    const run = startAgentRun(ctx, { actor: "claude-code", provider: "claude" });
    const log = new RunLog(ctx, run);
    const tap = claudeStreamTap(log);
    const line = (o: unknown) => `${JSON.stringify(o)}\n`;
    const assistant = (id: string, content: unknown[]) => ({
      type: "assistant",
      message: { id, content, usage: { input_tokens: 100, output_tokens: 10 } },
    });
    const result = (id: string, text: string) => ({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text }] }] },
    });
    // Split across chunks mid-line, and a message part repeated: each is logged once.
    const a1 = line(assistant("m1", [{ type: "thinking", thinking: "Find work for Jane Example first." }]));
    tap.push(a1.slice(0, 20));
    tap.push(a1.slice(20));
    tap.push(line(assistant("m1", [{ type: "tool_use", id: "c1", name: "mcp__broker-break__next_job", input: {} }])));
    tap.push(line(assistant("m1", [{ type: "tool_use", id: "c1", name: "mcp__broker-break__next_job", input: {} }])));
    audit(ctx.db, "claude-code", "job.issue", "scan", "scn_1", { personId: p.id, broker: "spokeo", purpose: "sweep" });
    addRunJob(ctx, run, "scn_1");
    tap.push(line(result("c1", JSON.stringify({ job: { id: "scn_1", search: { names: ["Jane Example"] } } }))));
    tap.push(
      line(
        assistant("m2", [
          { type: "text", text: "Searching for Jane Example." },
          {
            type: "tool_use",
            id: "c2",
            name: "mcp__playwright__browser_navigate",
            input: { url: "https://spokeo.com/Jane-Example" },
          },
        ]),
      ),
    );
    expect(getRun(ctx, run).tokens).toMatchObject({ input: 200, output: 20 });
    expect(getRun(ctx, run).jobs[0]).toMatchObject({
      id: "scn_1",
      status: "running",
      siteName: "spokeo",
      personName: "Jane",
    });
    tap.push(line(result("c2", "Page: Jane Example, 36, Phoenix")));
    tap.end();

    const masked = runSteps(ctx, run).steps;
    expect(masked.map((s) => [s.kind, s.jobId, s.summary])).toEqual([
      ["thinking", null, "Thought it through"],
      ["tool_call", null, "Asked for the next job"],
      ["tool_result", "scn_1", "Got a job"],
      ["message", "scn_1", "Said"],
      ["tool_call", "scn_1", "Opened spokeo.com"],
      ["tool_result", "scn_1", "Done"],
    ]);
    expect(masked[0]!.body).toBe("Find work for [name] [name] first.");
    expect(masked[4]!.body).toContain("https://spokeo.com/[name]-[name]");
    expect(masked[5]).toMatchObject({ body: null, hidden: true });
    expect(JSON.stringify(masked)).not.toContain("Jane");
    // Nothing personal is stored in the clear.
    const raw = JSON.stringify(ctx.db.select().from(agentRunStep).all());
    expect(raw).not.toContain("Jane");
    // Show details opens it all; the page asks every few seconds, but it's audited once.
    expect(runSteps(ctx, run, { reveal: true }).steps[5]!.body).toBe("Page: Jane Example, 36, Phoenix");
    expect(runSteps(ctx, run, { after: masked[3]!.id }).steps).toHaveLength(2);
    const reader = { ...ctx, actor: "dashboard" };
    auditRunReveal(reader, run);
    auditRunReveal(reader, run);
    const reveals = ctx.db
      .select()
      .from(event)
      .all()
      .filter((e) => e.action === "agent_run.reveal");
    expect(reveals).toHaveLength(1);
  });

  test("runs list like pipelines: numbered, with each job's state from its report", () => {
    const first = startAgentRun(ctx, { actor: "openai-agent", provider: "openai" });
    finishAgentRun(ctx, first, { usage: { ...emptyUsage(), input: 5, output: 5, reported: true }, outcome: "ok" });
    // An hour earlier, so the two can't start in the same millisecond.
    ctx.db
      .update(agentRun)
      .set({ startedAt: new Date(Date.now() - 3_600_000).toISOString() })
      .where(eq(agentRun.id, first))
      .run();
    const run = startAgentRun(ctx, { actor: "openai-agent", provider: "openai" });
    for (const [id, result] of [
      ["scn_a", "not_found"],
      ["scn_b", "blocked"],
      ["scn_c", null],
    ] as const) {
      audit(ctx.db, "openai-agent", "job.issue", "scan", id, { personId: null, broker: "spokeo", purpose: "sweep" });
      addRunJob(ctx, run, id);
      if (result) audit(ctx.db, "openai-agent", "job.report", "scan", id, { broker: "spokeo", result });
    }
    expect(currentRun(ctx)).toMatchObject({ id: run, number: 2, status: "running" });
    expect(getRun(ctx, run).jobs.map((j) => j.status)).toEqual(["passed", "attention", "running"]);
    finishAgentRun(ctx, run, { usage: emptyUsage(), outcome: "ok" });
    const [latest, older] = listRuns(ctx);
    expect(latest).toMatchObject({ id: run, number: 2, status: "attention" });
    expect(latest!.jobs.map((j) => j.status)).toEqual(["passed", "attention", "unfinished"]);
    expect(older).toMatchObject({ number: 1, status: "passed" });
    expect(currentRun(ctx)).toBeNull();
  });

  test("each finished job says what it changed, in counts, and when it's tried again", () => {
    const run = startAgentRun(ctx, { actor: "claude-code", provider: "claude" });
    const jobs = [
      [
        "scn_found",
        "scan",
        "found",
        {
          listings: [
            { id: "lst_a", status: "found", isNew: true },
            { id: "lst_b", status: "needs_human", isNew: true },
            { id: "lst_c", status: "found", isNew: false },
          ],
          rechecked: [],
          tasks: 1,
        },
      ],
      [
        "scn_recheck",
        "scan",
        "not_found",
        {
          purpose: "recheck",
          listings: [],
          rechecked: [{ listingId: "lst_d", outcome: "removed", status: "removed" }],
          tasks: 0,
        },
      ],
      [
        "scn_blocked",
        "scan",
        "blocked",
        { check: { vendor: "cloudflare", kind: "checkbox" }, listings: [], rechecked: [], tasks: 1 },
      ],
      ["scn_error", "scan", "error", { listings: [], rechecked: [], tasks: 0 }],
      ["req_sent", "removal_request", "submitted", { hasRef: true, tasks: 0 }],
      ["req_blocked", "removal_request", "blocked", { tasks: 1 }],
      ["eml_given_up", "email_confirmation", "error", { tasks: 1 }],
      ["web_watch", "web_job", "found", { kind: "watch", reported: 2, new: ["a.test", "b.test"] }],
    ] as const;
    for (const [id, entity, result, details] of jobs) {
      audit(ctx.db, "claude-code", "job.issue", entity, id, {
        personId: null,
        broker: "spokeo",
        ...(entity === "web_job" ? { kind: "watch" } : {}),
      });
      addRunJob(ctx, run, id);
      audit(ctx.db, "claude-code", "job.report", entity, id, { broker: "spokeo", result, ...details });
    }
    finishAgentRun(ctx, run, { usage: emptyUsage(), outcome: "ok" });
    const r = getRun(ctx, run);
    // Some errors among other results: mixed, not failed.
    expect(r.status).toBe("mixed");
    const by = new Map(r.jobs.map((j) => [j.id, j.outcome!]));
    expect(by.get("scn_found")).toMatchObject({
      listings: { new: 2, toReview: 1, seenAgain: 1 },
      tasks: 1,
      retryAt: null,
    });
    expect(by.get("scn_recheck")!.rechecks).toEqual({ removed: 1, stillListed: 0 });
    const blocked = by.get("scn_blocked")!;
    expect(blocked.blockedBy).toEqual({ who: "Cloudflare", what: "a checkbox" });
    const reported = Date.parse(r.jobs[2]!.finishedAt!);
    expect(Date.parse(blocked.retryAt!) - reported).toBe(24 * 3_600_000);
    expect(by.get("scn_error")!.retryAt).not.toBeNull();
    expect(by.get("req_sent")).toMatchObject({ confirmationRef: true, retryAt: null });
    // A blocked opt-out waits on its task; it isn't retried on a timer.
    expect(by.get("req_blocked")).toMatchObject({ tasks: 1, retryAt: null });
    expect(by.get("web_watch")!.newBrokers).toBe(2);
    // An error that handed the job to a person (a link that failed too often) isn't retried.
    expect(by.get("eml_given_up")).toMatchObject({ tasks: 1, retryAt: null });
  });

  test("a run fails only when the agent stopped with an error or every job hit one", () => {
    const run = startAgentRun(ctx, { actor: "claude-code", provider: "claude" });
    for (const id of ["scn_e1", "scn_e2"]) {
      audit(ctx.db, "claude-code", "job.issue", "scan", id, { personId: null, broker: "spokeo", purpose: "sweep" });
      addRunJob(ctx, run, id);
      audit(ctx.db, "claude-code", "job.report", "scan", id, { broker: "spokeo", result: "error" });
    }
    finishAgentRun(ctx, run, { usage: emptyUsage(), outcome: "ok" });
    expect(getRun(ctx, run).status).toBe("failed");
  });

  test("a run left running by a restart shows as cut off", () => {
    const run = startAgentRun(ctx, { actor: "claude-code", provider: "claude" });
    ctx.db.update(agentRun).set({ startedAt: "2026-01-01T00:00:00.000Z" }).run();
    expect(getRun(ctx, run).status).toBe("interrupted");
    expect(currentRun(ctx)).toBeNull();
  });

  test("a run whose log went quiet is cut off; a run still logging is live", () => {
    const run = startAgentRun(ctx, { actor: "claude-code", provider: "claude" });
    const twentyAgo = new Date(Date.now() - 20 * 60_000).toISOString();
    ctx.db.update(agentRun).set({ startedAt: twentyAgo }).run();
    expect(getRun(ctx, run).status).toBe("interrupted");
    new RunLog(ctx, run).note("Still going");
    expect(getRun(ctx, run).status).toBe("running");
    expect(currentRun(ctx)?.id).toBe(run);
  });

  test("a run that failed at the start keeps its log, and stays out of the token report", () => {
    const run = startAgentRun(ctx, { actor: "openai-agent", provider: "openai" });
    new RunLog(ctx, run).note("Ended with an error", "401: bad key");
    finishAgentRun(ctx, run, { usage: emptyUsage(), outcome: "error" });
    expect(getRun(ctx, run).status).toBe("failed");
    expect(runSteps(ctx, run).steps[0]!.body).toBe("401: bad key");
    expect(tokenReport(ctx, "day").totals.runs).toBe(0);
  });

  test("only a person stops a run, and only one going in this app", () => {
    const run = startAgentRun(ctx, { actor: "claude-code", provider: "claude" });
    const person = { ...ctx, actor: "dashboard" };
    expect(() => stopRun(person, run)).toThrow("isn't going in this app");
    let stopped = false;
    const release = onRunStop(run, () => {
      stopped = true;
    });
    expect(getRun(ctx, run).canStop).toBe(true);
    expect(() => stopRun(ctx, run)).toThrow("Only a person");
    stopRun(person, run);
    expect(stopped).toBe(true);
    release();
    expect(getRun(ctx, run).canStop).toBe(false);
  });

  test("old logs are pruned; the run stays", () => {
    const run = startAgentRun(ctx, { actor: "claude-code", provider: "claude" });
    new RunLog(ctx, run).note("Started");
    pruneRunLogs(ctx, new Date(Date.now() + 10 * 86_400_000));
    expect(runSteps(ctx, run).steps).toHaveLength(1);
    pruneRunLogs(ctx, new Date(Date.now() + 31 * 86_400_000));
    expect(runSteps(ctx, run).steps).toHaveLength(0);
    expect(getRun(ctx, run).id).toBe(run);
  });
});
