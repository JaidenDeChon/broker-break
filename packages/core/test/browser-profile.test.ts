import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import {
  describeBrowserProfile,
  forgetBrowserProfile,
  getBrowserEngine,
  hostBrowserOn,
  setBrowserEngine,
  setHostBrowser,
} from "../src/agent-browser";
import {
  browserProfileDir,
  CAMOUFOX_IDENTITY,
  lockProfile,
  prepareProfile,
  profileInUse,
  pruneProfile,
  readBrowserEngine,
} from "../src/browser-profile";
import { type Context, initialize, openContext } from "../src/context";
import { task } from "../src/db/schema";
import { helperCheckIn } from "../src/helper";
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

  test("blocks permission requests and forgets any a site was given", () => {
    mkdirSync(join(dir, "Default"), { recursive: true });
    writeFileSync(
      join(dir, "Default", "Preferences"),
      JSON.stringify({
        profile: {
          content_settings: {
            exceptions: { notifications: { "https://example.com:443,*": { setting: 1 } }, cookies: { x: 1 } },
          },
        },
      }),
    );
    prepareProfile(dir);
    const prefs = JSON.parse(readFileSync(join(dir, "Default", "Preferences"), "utf8"));
    expect(prefs.profile.default_content_setting_values).toMatchObject({
      notifications: 2,
      geolocation: 2,
      media_stream_camera: 2,
      media_stream_mic: 2,
    });
    expect(prefs.profile.content_settings.exceptions.notifications).toBeUndefined();
    expect(prefs.profile.content_settings.exceptions.cookies).toEqual({ x: 1 });
    expect(prefs.profile.password_manager_enabled).toBe(false);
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

  test("Camoufox's keeps cookies, local storage and its fingerprint, not history or caches", () => {
    for (const f of [
      CAMOUFOX_IDENTITY,
      "cookies.sqlite",
      "cookies.sqlite-wal",
      "places.sqlite",
      "formhistory.sqlite",
      "sessionstore-backups/recovery.jsonlz4",
      "cache2/entries/x",
      "storage/default/https+++example.com/ls/data.sqlite",
      "storage/default/https+++example.com/.metadata-v2",
      "storage/default/https+++example.com/cache/morgue/x",
      "storage/default/https+++example.com/idb/x",
      "storage/permanent/chrome/x",
      "storage/default/stray-file",
    ]) {
      mkdirSync(join(dir, f, ".."), { recursive: true });
      writeFileSync(join(dir, f), "x");
    }
    pruneProfile(dir, "camoufox");
    const site = join(dir, "storage", "default", "https+++example.com");
    for (const kept of [CAMOUFOX_IDENTITY, "cookies.sqlite", "cookies.sqlite-wal"]) {
      expect(existsSync(join(dir, kept))).toBe(true);
    }
    expect(existsSync(join(site, "ls", "data.sqlite"))).toBe(true);
    expect(existsSync(join(site, ".metadata-v2"))).toBe(true);
    for (const gone of ["places.sqlite", "formhistory.sqlite", "sessionstore-backups", "cache2", "storage/permanent"]) {
      expect(existsSync(join(dir, gone))).toBe(false);
    }
    for (const gone of ["cache", "idb"]) expect(existsSync(join(site, gone))).toBe(false);
    expect(existsSync(join(dir, "storage", "default", "stray-file"))).toBe(false);
  });

  test("a person chooses the browser once it's there, and blocked sites are searched again", async () => {
    const paths = tempPaths();
    try {
      await initialize(paths, { actor: "test" });
      const agent: Context = await openContext(paths, "claude-code");
      const person: Context = { ...agent, actor: "dashboard" };
      expect(getBrowserEngine(person)).toBe("chromium");
      expect(() => setBrowserEngine(agent, "camoufox", true)).toThrow(/person/);
      expect(() => setBrowserEngine(person, "camoufox", false)).toThrow(/Download/);
      person.db.insert(task).values({ id: "t1", kind: "search" }).run();
      setBrowserEngine(person, "camoufox", true);
      expect(readBrowserEngine(paths.dataDir)).toBe("camoufox");
      expect(person.db.select().from(task).where(eq(task.id, "t1")).get()?.retrySoon).toBe(true);
    } finally {
      paths.cleanup();
    }
  });

  test("a person turns on Chrome on the computer once the helper can, and blocked sites are searched again", async () => {
    const paths = tempPaths();
    try {
      await initialize(paths, { actor: "test" });
      const agent: Context = await openContext(paths, "claude-code");
      const person: Context = { ...agent, actor: "dashboard" };
      expect(hostBrowserOn(person)).toBe(false);
      expect(() => setHostBrowser(agent, true)).toThrow(/person/);
      expect(() => setHostBrowser(person, true)).toThrow(/newest Broker Break helper/);
      helperCheckIn(person, { os: "mac", version: "4" });
      person.db.insert(task).values({ id: "t1", kind: "search" }).run();
      expect(setHostBrowser(person, true)).toEqual({ onHost: true });
      expect(hostBrowserOn(person)).toBe(true);
      expect(person.db.select().from(task).where(eq(task.id, "t1")).get()?.retrySoon).toBe(true);
      // Off works whatever the helper.
      expect(setHostBrowser(person, false)).toEqual({ onHost: false });
      expect(hostBrowserOn(person)).toBe(false);
    } finally {
      paths.cleanup();
    }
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
      const camoufox = browserProfileDir(paths.dataDir, "camoufox");
      prepareProfile(camoufox, "camoufox");
      const held = lockProfile(camoufox)!;
      expect(() => forgetBrowserProfile(person)).toThrow(/open/);
      expect(existsSync(profile)).toBe(true);
      held();
      forgetBrowserProfile(person);
      expect(existsSync(profile)).toBe(false);
      expect(existsSync(camoufox)).toBe(false);
    } finally {
      paths.cleanup();
    }
  });
});
