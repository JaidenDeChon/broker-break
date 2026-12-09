import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeBrowserProfile, forgetBrowserProfile } from "../src/agent-browser";
import { browserProfileDir, lockProfile, prepareProfile, profileInUse, pruneProfile } from "../src/browser-profile";
import { type Context, initialize, openContext } from "../src/context";
import { tempPaths } from "./helpers";

let dir: string;
beforeEach(() => {
  dir = join(mkdtempSync(join(tmpdir(), "pd-profile-")), "profile");
});
afterEach(() => rmSync(join(dir, ".."), { recursive: true, force: true }));

describe("the agent browser's saved profile", () => {
  test("never keeps history, autofill or passwords, and keeps what Chromium saved", () => {
    mkdirSync(join(dir, "Default"), { recursive: true });
    writeFileSync(join(dir, "Default", "Preferences"), JSON.stringify({ history: { other: 1 }, kept: true }));
    prepareProfile(dir);
    const prefs = JSON.parse(readFileSync(join(dir, "Default", "Preferences"), "utf8"));
    expect(prefs).toMatchObject({
      kept: true,
      history: { other: 1, saving_disabled: true },
      autofill: { profile_enabled: false, credit_card_enabled: false },
      credentials_enable_service: false,
    });
  });

  test("is held by one run at a time; a lock left by a run that died is taken over", () => {
    expect(profileInUse(dir)).toBe(false);
    const release = lockProfile(dir)!;
    expect(profileInUse(dir)).toBe(true);
    expect(lockProfile(dir)).toBeNull();
    release();
    expect(profileInUse(dir)).toBe(false);
    writeFileSync(`${dir}.lock`, "999999999 1"); // its process is gone
    expect(profileInUse(dir)).toBe(false);
    writeFileSync(`${dir}.lock`, `${process.pid} not-its-start-time`); // a reused pid
    expect(profileInUse(dir)).toBe(false);
    expect(lockProfile(dir)).not.toBeNull();
  });

  test("keeps only cookies, site storage and settings", () => {
    for (const f of [
      "Default/Sessions/Session_1",
      "Default/History",
      "Default/Cookies",
      "Default/Local Storage/x",
      "Local State",
      "Default/Favicons",
    ]) {
      mkdirSync(join(dir, f, ".."), { recursive: true });
      writeFileSync(join(dir, f), "x");
    }
    pruneProfile(dir);
    expect(existsSync(join(dir, "Default", "Cookies"))).toBe(true);
    expect(existsSync(join(dir, "Default", "Local Storage", "x"))).toBe(true);
    expect(existsSync(join(dir, "Local State"))).toBe(true);
    for (const gone of ["Sessions", "History", "Favicons"]) expect(existsSync(join(dir, "Default", gone))).toBe(false);
  });

  test("only a person clears it, and not while a run has it open", async () => {
    const paths = tempPaths();
    try {
      await initialize(paths, { actor: "test" });
      const agent: Context = await openContext(paths, "claude-code");
      const person: Context = { ...agent, actor: "dashboard" };
      const profile = browserProfileDir(paths.dataDir);
      prepareProfile(profile);
      expect(describeBrowserProfile(person)).toMatchObject({ saved: true, inUse: false });
      expect(() => forgetBrowserProfile(agent)).toThrow(/person/);
      const release = lockProfile(profile)!;
      expect(describeBrowserProfile(person).inUse).toBe(true);
      expect(() => forgetBrowserProfile(person)).toThrow(/open/);
      release();
      forgetBrowserProfile(person);
      expect(existsSync(profile)).toBe(false);
    } finally {
      paths.cleanup();
    }
  });
});
