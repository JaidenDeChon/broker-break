import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Context, initialize, openContext } from "../src/context";
import {
  dropHostBrowser,
  helperCheckIn,
  helperPlan,
  helperProgress,
  helperStatus,
  isHelperToken,
  keepHostBrowser,
  requestHelperJob,
  requestHostBrowser,
} from "../src/helper";
import { helperSetupDownload } from "../src/helper-setup";
import { checkForUpdate, installedVersion } from "../src/updates";
import { zip } from "../src/zip";
import { tempPaths } from "./helpers";

let paths: ReturnType<typeof tempPaths>;
let ctx: Context;
const t0 = new Date("2026-12-10T10:00:00Z");
const at = (s: number) => new Date(t0.getTime() + s * 1000);

beforeEach(async () => {
  paths = tempPaths();
  await initialize(paths, { actor: "test" });
  ctx = await openContext(paths, "dashboard");
});
afterEach(() => paths.cleanup());

describe("helper jobs", () => {
  test("a person asks, the helper takes it, reports, and it ends", () => {
    expect(() => requestHelperJob(ctx, "update", t0)).toThrow("isn't running");
    helperCheckIn(ctx, { os: "mac", version: "1" }, t0);
    expect(helperStatus(ctx, at(5))).toMatchObject({ connected: true, setUp: true, os: "mac", job: null });

    const job = requestHelperJob(ctx, "update", at(6));
    expect(() => requestHelperJob(ctx, "update", at(7))).toThrow("still busy");
    expect(helperCheckIn(ctx, { os: "mac", version: "1" }, at(8)).job).toEqual({ id: job.id, action: "update" });
    expect(helperStatus(ctx, at(9)).job?.state).toBe("running");

    helperProgress(ctx, job.id, { state: "running", log: "==> Building" }, at(10));
    expect(helperStatus(ctx, at(11)).job).toMatchObject({ state: "running", log: "==> Building" });
    helperProgress(ctx, job.id, { state: "done", log: "==> Building\nBroker Break is running" }, at(200));
    expect(helperStatus(ctx, at(201)).job).toMatchObject({ state: "done" });
    // A late "running" doesn't reopen it.
    helperProgress(ctx, job.id, { state: "running", log: "x" }, at(202));
    expect(helperStatus(ctx, at(203)).job?.state).toBe("done");
    expect(() => helperProgress(ctx, "other", { state: "done", log: "" }, at(204))).toThrow("No such");
  });

  test("agents can't ask", async () => {
    helperCheckIn(ctx, { os: "linux", version: "1" }, t0);
    const agent = await openContext(paths, "claude-code");
    expect(() => requestHelperJob(agent, "update", at(1))).toThrow("Only a person");
  });

  test("a helper that went quiet is offline, and its job ends", () => {
    helperCheckIn(ctx, { os: "windows", version: "1" }, t0);
    expect(helperStatus(ctx, at(60)).connected).toBe(false);
    helperCheckIn(ctx, { os: "windows", version: "1" }, at(61));
    const job = requestHelperJob(ctx, "update", at(62));
    helperCheckIn(ctx, { os: "windows", version: "1" }, at(63));
    // While it works it doesn't check in, but its progress keeps it connected.
    helperProgress(ctx, job.id, { state: "running", log: "" }, at(120));
    expect(helperStatus(ctx, at(130)).connected).toBe(true);
    const ended = helperStatus(ctx, at(120 + 31 * 60)).job;
    expect(ended).toMatchObject({ state: "failed" });
    expect(ended?.log).toContain("stopped answering");
  });

  test("an unclaimed job ends after ten minutes", () => {
    helperCheckIn(ctx, { os: "mac", version: "1" }, t0);
    requestHelperJob(ctx, "update", at(1));
    expect(helperStatus(ctx, at(11 * 60)).job?.state).toBe("failed");
  });

  test("the token is checked against its hash", () => {
    const hash = createHash("sha256").update("abc").digest("hex");
    expect(isHelperToken("abc", hash)).toBe(true);
    expect(isHelperToken("abd", hash)).toBe(false);
    expect(isHelperToken(hash, hash)).toBe(false);
    expect(isHelperToken("", "")).toBe(false);
    expect(isHelperToken("abc", "")).toBe(false);
    expect(isHelperToken(undefined, hash)).toBe(false);
  });

  test("a helper that restarts mid-job ends that job", () => {
    helperCheckIn(ctx, { os: "mac", version: "1" }, t0);
    const job = requestHelperJob(ctx, "update", at(1));
    helperCheckIn(ctx, { os: "mac", version: "1" }, at(2));
    helperProgress(ctx, job.id, { state: "running", log: "==> Building" }, at(3));
    expect(helperCheckIn(ctx, { os: "mac", version: "1" }, at(20)).job).toBeNull();
    expect(helperStatus(ctx, at(21)).job).toMatchObject({ state: "failed" });
    expect(helperStatus(ctx, at(21)).job?.log).toContain("restarted");
  });

  test("passphrase installs update too: the dashboard asks for the passphrase after the restart", () => {
    helperCheckIn(ctx, { os: "mac", version: "1" }, t0);
    writeFileSync(paths.keyFile, "pd-locked-key.v1:abc\n");
    expect(requestHelperJob(ctx, "update", at(1)).action).toBe("update");
  });

  test("a plan is only for the helper, and isn't kept once the job ends", () => {
    helperCheckIn(ctx, { os: "mac", version: "3" }, t0);
    const job = requestHelperJob(ctx, "apply", at(1), { plan: "key secret\n" });
    expect(helperStatus(ctx, at(2)).job).not.toHaveProperty("plan");
    expect(() => helperPlan(ctx, job.id, at(2))).toThrow("No plan");
    helperCheckIn(ctx, { os: "mac", version: "3" }, at(3));
    expect(helperPlan(ctx, job.id, at(4))).toBe("key secret\n");
    helperProgress(ctx, job.id, { state: "done", log: "Saved the new key file." }, at(5));
    expect(() => helperPlan(ctx, job.id, at(6))).toThrow("No plan");
    expect(JSON.stringify(helperStatus(ctx, at(6)))).not.toContain("secret");
  });
});

describe("updates", () => {
  const sha = (c: string) => c.repeat(40);
  const commit = (s: string, title: string) => ({
    sha: s,
    html_url: `https://github.com/x/${s}`,
    commit: { message: `${title}\n\nbody`, committer: { date: "2026-12-09T00:00:00Z" } },
  });
  const github = (commits: unknown[]): typeof fetch => (async () => Response.json(commits)) as unknown as typeof fetch;
  const main = github([
    commit(sha("c"), "Third (#3)"),
    commit(sha("b"), "Second (#2)"),
    commit(sha("a"), "First (#1)"),
  ]);

  test("counts what's missing, newest first", async () => {
    const info = await checkForUpdate(sha("a"), main);
    expect(info.behind).toBe(2);
    expect(info.changes.map((c) => c.title)).toEqual(["Third (#3)", "Second (#2)"]);
    expect(info.latest.sha).toBe(sha("c"));
  });

  test("up to date, unknown, and too far back to count", async () => {
    expect(await checkForUpdate(sha("c"), main)).toMatchObject({ behind: 0, changes: [] });
    expect(await checkForUpdate(null, main)).toMatchObject({ behind: null, changes: [] });
    const old = await checkForUpdate(sha("d"), main);
    expect(old.behind).toBeNull();
    expect(old.changes).toHaveLength(3);
  });

  test("GitHub failing is an error", async () => {
    const down = (async () => new Response("", { status: 503 })) as unknown as typeof fetch;
    await expect(checkForUpdate(sha("a"), down)).rejects.toThrow("503");
  });

  test("only a full commit counts as a version", () => {
    expect(installedVersion({ PD_VERSION: sha("a") })).toBe(sha("a"));
    expect(installedVersion({ PD_VERSION: "dev" })).toBeNull();
    expect(installedVersion({})).toBeNull();
  });
});

describe("Chrome on the computer, for a run", () => {
  test("only a new enough helper on a Mac or Windows PC opens it, and only for a person or the scheduler", async () => {
    const opts = { port: 23456, minutes: 65 };
    expect(requestHostBrowser(ctx, opts, t0)).toBe("The helper on your computer isn't running.");
    helperCheckIn(ctx, { os: "linux", version: "4" }, t0);
    expect(helperStatus(ctx, at(1)).hostBrowser).toBe(false);
    expect(requestHostBrowser(ctx, opts, at(1))).toContain("Mac or Windows");
    helperCheckIn(ctx, { os: "mac", version: "3" }, at(2));
    expect(helperStatus(ctx, at(3)).hostBrowser).toBe(false);
    expect(requestHostBrowser(ctx, opts, at(3))).toContain("older version");
    helperCheckIn(ctx, { os: "mac", version: "4" }, at(4));
    expect(helperStatus(ctx, at(5)).hostBrowser).toBe(true);

    const agent = await openContext(paths, "claude-code");
    expect(() => requestHostBrowser(agent, opts, at(5))).toThrow("Only a person");
    expect(() => requestHostBrowser(ctx, { port: 80, minutes: 5 }, at(5))).toThrow("port");

    const job = requestHostBrowser({ ...ctx, actor: "scheduler" }, opts, at(5));
    if (typeof job === "string") throw new Error(job);
    expect(job).toMatchObject({ action: "browser", state: "queued", by: "scheduler" });
    expect(job).not.toHaveProperty("plan");
    expect(requestHostBrowser(ctx, opts, at(6))).toContain("busy");
    expect(() => requestHelperJob(ctx, "update", at(6))).toThrow("Chrome open for a run");
    expect(helperCheckIn(ctx, { os: "mac", version: "4" }, at(7)).job).toEqual({ id: job.id, action: "browser" });
    expect(helperPlan(ctx, job.id, at(8))).toBe("port 23456\nminutes 65\n");
  });

  test("a run that gives up on Chrome ends the job, and the helper reads that and closes it", () => {
    helperCheckIn(ctx, { os: "windows", version: "4" }, t0);
    const queued = requestHostBrowser(ctx, { port: 23456, minutes: 5 }, at(1));
    if (typeof queued === "string") throw new Error(queued);
    dropHostBrowser(ctx, queued.id, "The run stopped waiting for Chrome.", at(2));
    // Never handed out.
    expect(helperCheckIn(ctx, { os: "windows", version: "4" }, at(3)).job).toBeNull();

    const job = requestHostBrowser(ctx, { port: 23457, minutes: 5 }, at(4));
    if (typeof job === "string") throw new Error(job);
    helperCheckIn(ctx, { os: "windows", version: "4" }, at(5));
    helperProgress(ctx, job.id, { state: "running", log: "Opened Chrome for a run." }, at(6));
    dropHostBrowser(ctx, job.id, "The run ended, so Chrome was closed.", at(7));
    // What the helper's next report gets back.
    expect(helperProgress(ctx, job.id, { state: "running", log: "x" }, at(8)).state).toBe("failed");
    expect(helperStatus(ctx, at(9)).job?.log).toBe("Opened Chrome for a run.\nThe run ended, so Chrome was closed.");
    expect(keepHostBrowser(ctx, job.id, at(9))).toBe(false);
    // Other jobs aren't touched.
    const update = requestHelperJob(ctx, "update", at(10));
    dropHostBrowser(ctx, update.id, "no", at(11));
    expect(helperStatus(ctx, at(12)).job?.state).toBe("queued");
  });
});

describe("a run that's gone", () => {
  const MINUTE = 60;
  const open = () => {
    helperCheckIn(ctx, { os: "mac", version: "5" }, t0);
    const job = requestHostBrowser(ctx, { port: 23456, minutes: 65 }, at(1));
    if (typeof job === "string") throw new Error(job);
    helperCheckIn(ctx, { os: "mac", version: "5" }, at(2));
    return job.id;
  };
  const report = (id: string, seconds: number) =>
    helperProgress(ctx, id, { state: "running", log: "Opened Chrome for a run." }, at(seconds));

  test("Chrome stays open while its run says it wants it, and closes two minutes after it stopped saying so", () => {
    const id = open();
    for (let s = MINUTE; s <= 10 * MINUTE; s += MINUTE) {
      expect(keepHostBrowser(ctx, id, at(s))).toBe(true);
      expect(report(id, s + 1).state).toBe("running");
    }
    expect(report(id, 12 * MINUTE).state).toBe("running");
    const over = report(id, 12 * MINUTE + 1);
    expect(over.state).toBe("failed");
    expect(over.log).toContain("ended without closing it");
    expect(helperStatus(ctx, at(12 * MINUTE + 2)).job?.log).toContain("Opened Chrome for a run.");
    expect(keepHostBrowser(ctx, id, at(12 * MINUTE + 3))).toBe(false);
  });

  test("other jobs take as long as they take", () => {
    helperCheckIn(ctx, { os: "mac", version: "5" }, t0);
    const { id } = requestHelperJob(ctx, "update", at(1));
    helperCheckIn(ctx, { os: "mac", version: "5" }, at(2));
    expect(report(id, 10 * MINUTE).state).toBe("running");
  });
});

describe("downloads", () => {
  test("the zip unzips, keeping the script runnable", () => {
    const dir = mkdtempSync(join(tmpdir(), "pd-zip-"));
    try {
      writeFileSync(
        join(dir, "a.zip"),
        zip([{ path: "x/run.command", data: "#!/bin/sh\necho hi\n", executable: true }]),
      );
      execFileSync("unzip", ["-q", "a.zip"], { cwd: dir });
      expect(readFileSync(join(dir, "x/run.command"), "utf8")).toContain("echo hi");
      expect(statSync(join(dir, "x/run.command")).mode & 0o111).toBeTruthy();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the setup file for each computer", () => {
    const mac = helperSetupDownload("mac");
    expect(mac.name).toBe("Set up Broker Break helper.zip");
    expect(mac.bytes.subarray(0, 2).toString()).toBe("PK");
    const win = helperSetupDownload("windows");
    expect(win.name.endsWith(".bat")).toBe(true);
    const text = win.bytes.toString();
    // What PowerShell gets: the part after the second marker.
    const script = text.split("#--- PowerShell ---#")[2] ?? "";
    expect(script).toContain("install.ps1");
    expect(script).not.toContain("@echo off");
    expect(text.replace(/\r\n/g, "")).not.toContain("\n");
  });
});
