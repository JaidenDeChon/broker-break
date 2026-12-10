import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Context, initialize, openContext } from "../src/context";
import { helperCheckIn, helperProgress, helperStatus, isHelperToken, requestHelperJob } from "../src/helper";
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
    // Taken once only.
    expect(helperCheckIn(ctx, { os: "mac", version: "1" }, at(9)).job).toBeNull();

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

  test("the token is compared whole", () => {
    expect(isHelperToken("abc", "abc")).toBe(true);
    expect(isHelperToken("abd", "abc")).toBe(false);
    expect(isHelperToken("ab", "abc")).toBe(false);
    expect(isHelperToken("", "")).toBe(false);
    expect(isHelperToken(undefined, "abc")).toBe(false);
  });
});

describe("updates", () => {
  const sha = (c: string) => c.repeat(40);
  const commit = (s: string, title: string) => ({
    sha: s,
    html_url: `https://github.com/x/${s}`,
    commit: { message: `${title}\n\nbody`, committer: { date: "2026-12-09T00:00:00Z" } },
  });
  const fake = (routes: Record<string, unknown>): typeof fetch =>
    // biome-ignore lint/suspicious/noExplicitAny: a stand-in for fetch
    (async (url: any) => {
      const path = String(url).replace(/^.*\/repos\/[^/]+\/[^/]+\//, "");
      return path in routes ? Response.json(routes[path]) : new Response("", { status: 404 });
    }) as typeof fetch;

  test("counts what's missing, newest first", async () => {
    const info = await checkForUpdate(
      sha("a"),
      fake({
        "commits/main": commit(sha("c"), "Third (#3)"),
        [`compare/${sha("a")}...main`]: {
          status: "behind",
          ahead_by: 2,
          commits: [commit(sha("b"), "Second (#2)"), commit(sha("c"), "Third (#3)")],
        },
      }),
    );
    expect(info.behind).toBe(2);
    expect(info.changes.map((c) => c.title)).toEqual(["Third (#3)", "Second (#2)"]);
  });

  test("up to date, unknown, and a commit GitHub doesn't have", async () => {
    const latest = { "commits/main": commit(sha("c"), "Third") };
    expect((await checkForUpdate(sha("c"), fake(latest))).behind).toBe(0);
    expect((await checkForUpdate(null, fake(latest))).behind).toBeNull();
    expect((await checkForUpdate(sha("d"), fake(latest))).behind).toBeNull();
  });

  test("only a full commit counts as a version", () => {
    expect(installedVersion({ PD_VERSION: sha("a") })).toBe(sha("a"));
    expect(installedVersion({ PD_VERSION: "dev" })).toBeNull();
    expect(installedVersion({})).toBeNull();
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
    const encoded = win.bytes.toString().match(/-EncodedCommand (\S+)/)?.[1] ?? "";
    expect(Buffer.from(encoded, "base64").toString("utf16le")).toContain("install.ps1");
    expect(win.bytes.toString()).toContain("\r\n");
  });
});
