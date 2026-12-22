import { describe, expect, test } from "bun:test";
import type { CheckState, Status } from "../src/lib/api";
import { checkLine } from "../src/lib/check-now";

const PAUSE_MESSAGE = "No run started: sites keep blocking this internet connection, so agents are paused.";
const last = (outcome: NonNullable<CheckState["last"]>["outcome"]): CheckState["last"] => ({
  startedAt: "2026-12-22T06:48:00.000Z",
  finishedAt: "2026-12-22T06:48:01.000Z",
  outcome,
});
const paused: NonNullable<Status["connectionPaused"]> = {
  pausedAt: "2026-12-22T05:00:00.000Z",
  sites: ["alpha", "bravo", "charlie"],
  nextTestAt: "2026-12-22T07:00:00.000Z",
  test: false,
};

describe("the line under the Overview header", () => {
  test("a check that ends on the pause offers Run anyway, even before /status says paused", () => {
    const line = checkLine({
      pressed: true,
      ended: true,
      last: last({ kind: "problem", message: PAUSE_MESSAGE, reason: "connection_paused" }),
    });
    expect(line).toEqual({ tone: "problem", text: PAUSE_MESSAGE, runAnyway: true });
  });

  test("while agents are paused, Run anyway shows without pressing Check now", () => {
    const line = checkLine({ paused });
    expect(line?.runAnyway).toBe(true);
    expect(line?.text).toMatch(/^Agents are paused/);
    // Also after a check that only ran the hourly test site.
    expect(
      checkLine({ paused, pressed: true, ended: true, last: last({ kind: "ran", message: "The run finished." }) })
        ?.runAnyway,
    ).toBe(true);
    expect(checkLine({ paused: { ...paused, test: true } })?.text).toContain("at the next check");
  });

  test("no Run anyway for other outcomes, or while a check is going", () => {
    const idle = { kind: "idle", message: "Nothing is due right now, so no run started." } as const;
    expect(checkLine({ pressed: true, ended: true, last: last(idle) })?.runAnyway).toBe(false);
    expect(checkLine({ paused, pressed: true, busy: true })).toEqual({
      tone: "working",
      text: "Checking mail and what's due…",
    });
    expect(checkLine({})).toBeNull();
  });

  test("an error or a stopped scheduler comes first", () => {
    expect(checkLine({ paused, error: "Sign in first." })).toEqual({
      tone: "problem",
      text: "Couldn't check: Sign in first.",
    });
    expect(checkLine({ paused, startReason: "stopped" })?.text).toMatch(/scheduler has stopped/);
  });
});
