import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createBackup, replaceWithBackup } from "../src/backup";
import { type Context, initialize, openContext } from "../src/context";
import { addPerson, listPeople } from "../src/people";
import { tempPaths } from "./helpers";

let paths: ReturnType<typeof tempPaths>;
let ctx: Context;

beforeEach(async () => {
  paths = tempPaths();
  await initialize(paths, { actor: "test" });
  ctx = await openContext(paths, "dashboard");
});
afterEach(() => paths.cleanup());

const person = (c: Context, name: string) =>
  addPerson(c, {
    displayName: name,
    jurisdiction: "AZ",
    consent: true,
    identifiers: [{ kind: "name", value: `${name} Example` }],
  });

test("the dashboard's restore puts the backup back and keeps what was there", async () => {
  person(ctx, "Jane");
  const backup = createBackup(ctx);
  person(ctx, "Sam");
  const out = replaceWithBackup(ctx, backup, new Date("2026-12-10T12:00:00Z"));
  expect(out.kept).toBe("before-restore-2026-12-10T12-00-00-000Z");

  const after = await openContext(paths, "dashboard");
  expect(listPeople(after).map((p) => p.displayName)).toEqual(["Jane"]);
  // What was there (with Sam) is kept, not deleted, and the staging folder is gone.
  expect(existsSync(join(paths.dataDir, out.kept, "broker-break.db"))).toBe(true);
  expect(readdirSync(paths.dataDir).some((f) => f.startsWith(".restore-"))).toBe(false);
});

test("refused: other keys, other files, agents", async () => {
  const other = tempPaths();
  try {
    await initialize(other, { actor: "test" });
    const theirs = createBackup(await openContext(other, "dashboard"));
    expect(() => replaceWithBackup(ctx, theirs)).toThrow("different vault key");
  } finally {
    other.cleanup();
  }
  expect(() => replaceWithBackup(ctx, new TextEncoder().encode("hello"))).toThrow("isn't a Broker Break backup");
  const agent = await openContext(paths, "claude-code");
  expect(() => replaceWithBackup(agent, createBackup(ctx))).toThrow("Only a person");
  // Nothing moved.
  expect(listPeople(ctx)).toEqual([]);
});

test("a restore that fails partway puts back what was there", async () => {
  person(ctx, "Jane");
  const backup = createBackup(ctx);
  person(ctx, "Sam");
  // A folder where the restored database goes makes the last step fail.
  const stamp = "2026-12-10T12-00-00-000Z";
  const blocker = join(paths.dataDir, `.restore-${stamp}`, "broker-break.db");
  const orig = fs.renameSync;
  const spy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (String(from) === blocker) throw new Error("disk trouble");
    return orig(from, to);
  });
  try {
    expect(() => replaceWithBackup(ctx, backup, new Date("2026-12-10T12:00:00Z"))).toThrow("disk trouble");
  } finally {
    spy.mockRestore();
  }
  const after = await openContext(paths, "dashboard");
  expect(
    listPeople(after)
      .map((p) => p.displayName)
      .sort(),
  ).toEqual(["Jane", "Sam"]);
  expect(readdirSync(paths.dataDir).some((f) => f.startsWith(".restore-"))).toBe(false);
});
