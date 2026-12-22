import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq, isNull } from "drizzle-orm";
import {
  BLOCKED_SITES_TO_PAUSE,
  connectionPause,
  RESUMED_BY_PERSON,
  resumeConnection,
  TEST_EVERY_MINUTES,
} from "../src/connection-block";
import { type Context, initialize, openContext } from "../src/context";
import { task } from "../src/db/schema";
import { countDue, nextJob, reportJob, type ScanJob } from "../src/jobs";
import { addPerson } from "../src/people";
import { completeTask } from "../src/tasks";
import { quietMonitoring, tempPaths } from "./helpers";

const SITES = ["alpha", "bravo", "charlie", "delta"];
const entry = (slug: string) => `
slug: ${slug}
name: ${slug[0]!.toUpperCase()}${slug.slice(1)}
domain: ${slug}.com
category: people_search
tier: 1
search:
  url: https://${slug}.com/name/{name_slug}
  by: [name]
opt_out:
  method: form
  url: https://${slug}.com/optout
  needs: [listing_url]
recheck_days: 30
turnaround_days: 3
sources:
  - title: test
    url: https://example.org
`;

let paths: ReturnType<typeof tempPaths>;
let catalogDir: string;
let ctx: Context;
const asPerson = (): Context => ({ ...ctx, actor: "cli" });
const at = (minutes: number) => new Date(Date.UTC(2026, 11, 10, 12, minutes));
const wall = { vendor: "cloudflare", kind: "blocked_page" } as const;

beforeEach(async () => {
  paths = tempPaths();
  catalogDir = mkdtempSync(join(tmpdir(), "pd-brokers-"));
  for (const s of SITES) writeFileSync(join(catalogDir, `${s}.yaml`), entry(s));
  process.env.PD_BROKERS_DIR = catalogDir;
  await initialize(paths, { actor: "test" });
  ctx = await openContext(paths, "claude-code");
  const p = addPerson(ctx, {
    displayName: "Jane",
    jurisdiction: "AZ",
    consent: true,
    identifiers: [{ kind: "name", value: "Jane Q Doe" }],
  });
  quietMonitoring(ctx, p.id);
});

afterEach(() => {
  paths.cleanup();
  rmSync(catalogDir, { recursive: true, force: true });
  delete process.env.PD_BROKERS_DIR;
});

const scanJob = (now: Date) => {
  const r = nextJob(ctx, { kind: "scan" }, now);
  return r.job as ScanJob | null;
};
const notices = () =>
  ctx.db
    .select()
    .from(task)
    .where(and(eq(task.kind, "notice"), isNull(task.doneAt)))
    .all();

/** Scans sites until the queue pauses; returns the sites that blocked. */
function blockUntilPaused(now: Date) {
  const blocked: string[] = [];
  for (let i = 0; i < BLOCKED_SITES_TO_PAUSE; i++) {
    const job = scanJob(now)!;
    reportJob(ctx, job.id, { result: "blocked", botCheck: wall }, now);
    blocked.push(job.broker.slug);
  }
  return blocked;
}

describe("a connection every site blocks", () => {
  test("pauses after several different sites show an access-denied page in a row, and says so once", () => {
    const blocked = blockUntilPaused(at(0));
    expect(new Set(blocked).size).toBe(BLOCKED_SITES_TO_PAUSE);
    const r = nextJob(ctx, {}, at(1));
    expect(r.job).toBeNull();
    expect((r as { reason: string }).reason).toMatch(/blocked this internet connection/);
    expect(notices()).toHaveLength(1);
    expect(notices()[0]!.notes).toMatch(/Alpha|Bravo|Charlie|Delta/);
    expect(connectionPause(ctx.db, at(1))?.sites).toEqual(blocked);
  });

  test("a CAPTCHA or a site that lets the agent in isn't a connection block", () => {
    let job = scanJob(at(0))!;
    reportJob(ctx, job.id, { result: "blocked", botCheck: wall }, at(0));
    job = scanJob(at(0))!;
    reportJob(ctx, job.id, { result: "blocked", botCheck: { vendor: "cloudflare", kind: "picture" } }, at(0));
    job = scanJob(at(0))!;
    reportJob(ctx, job.id, { result: "not_found" }, at(0));
    job = scanJob(at(0))!;
    reportJob(ctx, job.id, { result: "blocked", botCheck: wall }, at(0));
    expect(connectionPause(ctx.db, at(1))).toBeNull();
    expect(notices()).toHaveLength(0);
  });

  test("tests one site an hour; a site that lets the agent in ends the pause and retries the rest now", () => {
    const blocked = blockUntilPaused(at(0));
    expect(scanJob(at(TEST_EVERY_MINUTES - 1))).toBeNull();
    const test = scanJob(at(TEST_EVERY_MINUTES))!;
    expect(test).not.toBeNull();
    // Only one test until the next hour.
    expect(scanJob(at(TEST_EVERY_MINUTES + 1))).toBeNull();
    reportJob(ctx, test.id, { result: "not_found" }, at(TEST_EVERY_MINUTES + 2));
    expect(connectionPause(ctx.db, at(TEST_EVERY_MINUTES + 2))).toBeNull();
    expect(notices()).toHaveLength(0);
    // The sites blocked during the pause don't wait out the day-long retry delay.
    const again = scanJob(at(TEST_EVERY_MINUTES + 3))!;
    expect(blocked).toContain(again.broker.slug);
  });

  test("a test that's blocked again keeps the pause for another hour", () => {
    blockUntilPaused(at(0));
    const test = scanJob(at(TEST_EVERY_MINUTES))!;
    reportJob(ctx, test.id, { result: "blocked", botCheck: wall }, at(TEST_EVERY_MINUTES));
    expect(scanJob(at(TEST_EVERY_MINUTES + 30))).toBeNull();
    expect(notices()).toHaveLength(1);
  });

  test("the scheduler starts no run while paused, and one for the hourly test", () => {
    blockUntilPaused(at(0));
    expect(countDue(ctx, at(1))).toBe(0);
    expect(countDue(ctx, at(TEST_EVERY_MINUTES))).toBe(1);
  });

  test("a job handed out before the pause that got in doesn't end it", () => {
    const early = scanJob(at(0))!;
    blockUntilPaused(at(1));
    reportJob(ctx, early.id, { result: "not_found" }, at(2));
    expect(connectionPause(ctx.db, at(2))).not.toBeNull();
  });

  test("answering the notice makes the test due now; blocked again, a new notice says so", () => {
    blockUntilPaused(at(0));
    const first = notices()[0]!;
    completeTask(asPerson(), first.id, {}, at(5));
    expect(notices()).toHaveLength(0);
    const test = scanJob(at(6))!;
    expect(test).not.toBeNull();
    reportJob(ctx, test.id, { result: "blocked", botCheck: wall }, at(7));
    expect(connectionPause(ctx.db, at(7))).not.toBeNull();
    expect(notices()).toHaveLength(1);
    expect(notices()[0]!.id).not.toBe(first.id);
  });

  test("a site that lets the agent in closes the notice as the connection's doing, not the person's", () => {
    blockUntilPaused(at(0));
    const notice = notices()[0]!;
    const test = scanJob(at(TEST_EVERY_MINUTES))!;
    reportJob(ctx, test.id, { result: "not_found" }, at(TEST_EVERY_MINUTES));
    const closed = ctx.db.select().from(task).where(eq(task.id, notice.id)).get()!;
    expect(closed.decision).toBe("connection_ok");
  });

  test("a person can run anyway: the pause ends now, and comes back if sites keep blocking", () => {
    expect(resumeConnection(ctx, at(0))).toBe(false); // not paused: nothing to do
    const blocked = blockUntilPaused(at(0));
    const notice = notices()[0]!;
    expect(resumeConnection(ctx, at(1))).toBe(true);
    expect(connectionPause(ctx.db, at(1))).toBeNull();
    expect(ctx.db.select().from(task).where(eq(task.id, notice.id)).get()!.decision).toBe(RESUMED_BY_PERSON);
    // A full run, not one test job: the blocked sites are due again at once.
    expect(countDue(ctx, at(2))).toBeGreaterThan(1);
    expect(blocked).toContain(scanJob(at(2))!.broker.slug);
    // Still blocked: it pauses again after the same number of blocks, with a new notice.
    blockUntilPaused(at(3));
    expect(connectionPause(ctx.db, at(3))).not.toBeNull();
    expect(notices()).toHaveLength(1);
    expect(notices()[0]!.id).not.toBe(notice.id);
  });
});
