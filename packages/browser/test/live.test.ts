import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findLive, listLive, registerLive } from "../src/live";

let dir = "";
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("live browser registry", () => {
  test("lists what this process registers and removes it on unregister", () => {
    dir = mkdtempSync(join(tmpdir(), "live-"));
    const live = registerLive(dir, { id: "run-1", kind: "run", run: "r1", engine: "chromium" });
    expect(listLive(dir).map((b) => b.id)).toEqual(["run-1"]);
    expect(findLive(dir, "run-1")).toMatchObject({ run: "r1", port: 0, token: live.token });
    expect(live.token.length).toBeGreaterThan(20);
    expect(findLive(dir, "../run-1")).toBeUndefined();
    live.unregister();
    expect(listLive(dir)).toEqual([]);
  });

  test("drops entries left by processes that are gone, and junk files", () => {
    dir = mkdtempSync(join(tmpdir(), "live-"));
    const stale = join(dir, "old.json");
    writeFileSync(stale, JSON.stringify({ id: "old", owner: "999999999 1", port: 1, kind: "run", startedAt: "x" }));
    writeFileSync(join(dir, "junk.json"), "{");
    expect(listLive(dir)).toEqual([]);
    expect(existsSync(stale)).toBe(false);
  });
});
