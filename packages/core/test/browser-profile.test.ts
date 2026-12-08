import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { describeBrowserProfile, forgetBrowserProfile } from "../src/agent-browser";
import { browserProfileDir, prepareProfile, profileInUse } from "../src/browser-profile";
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

  test("is in use only while a live browser on this machine holds its lock", () => {
    mkdirSync(dir, { recursive: true });
    expect(profileInUse(dir)).toBe(false);
    symlinkSync(`${hostname()}-${process.pid}`, join(dir, "SingletonLock"));
    expect(profileInUse(dir)).toBe(true);
    rmSync(join(dir, "SingletonLock"));
    symlinkSync(`${hostname()}-999999999`, join(dir, "SingletonLock"));
    expect(profileInUse(dir)).toBe(false); // left by a browser that crashed
    rmSync(join(dir, "SingletonLock"));
    symlinkSync(`another-host-${process.pid}`, join(dir, "SingletonLock"));
    expect(profileInUse(dir)).toBe(false);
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
      symlinkSync(`${hostname()}-${process.pid}`, join(profile, "SingletonLock"));
      expect(() => forgetBrowserProfile(person)).toThrow(/open/);
      rmSync(join(profile, "SingletonLock"));
      forgetBrowserProfile(person);
      expect(existsSync(profile)).toBe(false);
    } finally {
      paths.cleanup();
    }
  });
});
