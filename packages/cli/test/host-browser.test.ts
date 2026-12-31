import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Context,
  helperCheckIn,
  helperProgress,
  helperStatus,
  initialize,
  openContext,
  setHostBrowser,
} from "@broker-break/core";
import { openHostBrowser } from "../src/host-browser";

let root: string;
let ctx: Context;
let notes: [string, string | undefined][];
const log = {
  note: (summary: string, body?: string) => {
    notes.push([summary, body]);
  },
};

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "pd-host-browser-"));
  const paths = {
    dataDir: join(root, "data"),
    keyFile: join(root, "secrets", "vault.key"),
    unlockedKeyFile: join(root, "run", "vault.key"),
  };
  await initialize(paths, { actor: "test" });
  ctx = await openContext(paths, "scheduler");
  notes = [];
  gateCalls = [];
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const turnOn = () => {
  helperCheckIn(ctx, { os: "mac", version: "4" });
  setHostBrowser({ ...ctx, actor: "dashboard" }, true);
};
/** What the gate was told, and one that Chrome goes through. */
let gateCalls: string[];
const gated = {
  gate: async () => ({
    port: 1,
    url: "",
    noteIn: (dir: string) => {
      gateCalls.push(`notes in ${dir}`);
    },
    askedForLoopback: async () => true,
    close: async () => {
      gateCalls.push("closed");
    },
  }),
  gated: async () => true,
};
/** A clock that moves only when the run waits. */
const clock = () => {
  let t = 0;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
  };
};

test("off: the run uses the browser in the container, saying nothing", async () => {
  expect(await openHostBrowser(ctx, { minutes: 60, log })).toBeNull();
  expect(notes).toEqual([]);
});

test("the helper opens Chrome, the run drives it, and closing it ends the helper's job", async () => {
  turnOn();
  const c = clock();
  let asked = 0;
  const quits: string[] = [];
  const host = await openHostBrowser(
    ctx,
    { minutes: 60, log },
    {
      ...c,
      ...gated,
      port: 23456,
      address: async () => "192.168.65.254",
      devtools: async (address, port) => {
        // The helper takes the job; Chrome answers on the second try.
        const job = helperStatus(ctx).job;
        if (job?.state === "queued") helperCheckIn(ctx, { os: "mac", version: "4" });
        return ++asked < 2 ? null : `ws://${address}:${port}/devtools/browser/abc`;
      },
      quit: async (endpoint) => {
        quits.push(endpoint);
      },
    },
  );
  expect(host?.endpoint).toBe("ws://192.168.65.254:23456/devtools/browser/abc");
  expect(notes).toEqual([["Opened Chrome on your computer", undefined]]);
  // This Chrome "doesn't quit"; the job ends anyway, which tells the helper to close it.
  host?.noteIn("/run");
  expect(gateCalls).toEqual(["notes in /run"]);
  await host?.close();
  expect(gateCalls).toEqual(["notes in /run", "closed"]);
  expect(quits).toEqual(["ws://192.168.65.254:23456/devtools/browser/abc"]);
  expect(helperStatus(ctx).job).toMatchObject({ action: "browser", state: "failed" });
  expect(helperStatus(ctx).job?.log).toContain("Chrome was closed");
});

test("no helper: the run says why and uses the browser in the container", async () => {
  turnOn();
  // The helper went quiet since.
  const later = { ...clock(), ...gated, now: () => Date.now() };
  helperCheckIn(ctx, { os: "mac", version: "4" }, new Date(Date.now() - 120_000));
  expect(await openHostBrowser(ctx, { minutes: 60, log }, later)).toBeNull();
  expect(notes[0]?.[0]).toContain("instead of Chrome on your computer");
  expect(notes[0]?.[1]).toContain("isn't running");
});

test("Chrome never answers: the job ends, so the helper closes it, and the run goes on without it", async () => {
  turnOn();
  const host = await openHostBrowser(
    ctx,
    { minutes: 60, log },
    {
      ...clock(),
      ...gated,
      address: async () => "192.168.65.254",
      devtools: async () => {
        if (helperStatus(ctx).job?.state === "queued") helperCheckIn(ctx, { os: "mac", version: "4" });
        return null;
      },
    },
  );
  expect(host).toBeNull();
  expect(notes[0]?.[1]).toContain("didn't answer");
  expect(gateCalls).toEqual(["closed"]);
  expect(helperStatus(ctx).job?.state).toBe("failed");
});

test("Chrome isn't installed: the helper's words go in the run's log", async () => {
  turnOn();
  const host = await openHostBrowser(
    ctx,
    { minutes: 60, log },
    {
      ...clock(),
      ...gated,
      address: async () => "192.168.65.254",
      devtools: async () => {
        const job = helperStatus(ctx).job;
        if (job?.state === "queued") {
          helperCheckIn(ctx, { os: "mac", version: "4" });
          helperProgress(ctx, job.id, { state: "failed", log: "Google Chrome isn't installed on this computer." });
        }
        return null;
      },
    },
  );
  expect(host).toBeNull();
  expect(notes[0]?.[1]).toBe("Google Chrome isn't installed on this computer.");
});

test("a Chrome that doesn't go through the gate is closed, and the run goes on without it", async () => {
  turnOn();
  const quits: string[] = [];
  const host = await openHostBrowser(
    ctx,
    { minutes: 60, log },
    {
      ...clock(),
      ...gated,
      gated: async () => false,
      port: 23456,
      address: async () => "192.168.65.254",
      devtools: async (address, port) => {
        if (helperStatus(ctx).job?.state === "queued") helperCheckIn(ctx, { os: "mac", version: "4" });
        return `ws://${address}:${port}/devtools/browser/abc`;
      },
      quit: async (endpoint) => {
        quits.push(endpoint);
      },
    },
  );
  expect(host).toBeNull();
  expect(quits).toHaveLength(1);
  expect(notes).toHaveLength(1);
  expect(notes[0]?.[1]).toContain("home network");
  expect(helperStatus(ctx).job?.state).toBe("failed");
  expect(gateCalls).toEqual(["closed"]);
});

test("without the gate, Chrome is never asked for", async () => {
  turnOn();
  const gate = async () => {
    throw new Error("port in use");
  };
  expect(await openHostBrowser(ctx, { minutes: 60, log }, { ...clock(), gate })).toBeNull();
  expect(notes[0]?.[1]).toContain("port in use");
  expect(helperStatus(ctx).job).toBeFalsy();
});

test("the run hears that Chrome closed under it, once, and not when it closes Chrome itself", async () => {
  turnOn();
  const open = () =>
    openHostBrowser(
      ctx,
      { minutes: 60, log },
      {
        ...clock(),
        ...gated,
        keepMs: 5,
        port: 23456,
        address: async () => "192.168.65.254",
        devtools: async (address, port) => {
          if (helperStatus(ctx).job?.state === "queued") helperCheckIn(ctx, { os: "mac", version: "5" });
          return `ws://${address}:${port}/devtools/browser/abc`;
        },
        quit: async () => {},
      },
    );
  let gone = 0;
  const count = () => {
    gone++;
  };
  const first = await open();
  first?.onGone(count);
  await Bun.sleep(50);
  expect(gone).toBe(0);
  // The person closed the window, so the helper's job is done.
  helperProgress(ctx, helperStatus(ctx).job!.id, { state: "done", log: "Chrome closed." });
  await Bun.sleep(50);
  expect(gone).toBe(1);
  await first?.close();

  const second = await open();
  second?.onGone(count);
  await second?.close();
  await Bun.sleep(50);
  expect(gone).toBe(1);
});
