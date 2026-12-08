import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";

/**
 * The agent browser's saved profile: one folder in the data volume, so a bot
 * check a site let us past keeps its cookie between runs instead of every run
 * arriving as a brand-new visitor. Only node built-ins here: the browser's MCP
 * launcher imports this with an empty environment.
 */

/** The profile's folder inside the data folder. */
export const BROWSER_PROFILE_DIR = "browser-profile";

export const browserProfileDir = (dataDir: string) => join(dataDir, BROWSER_PROFILE_DIR);

/**
 * True while a Chromium on this machine has the profile open. Chromium marks
 * an open profile with a SingletonLock link to "<host>-<pid>"; a link left by
 * a browser that crashed, or from another machine, doesn't count.
 */
export function profileInUse(dir: string): boolean {
  const lock = join(dir, "SingletonLock");
  try {
    if (!lstatSync(lock).isSymbolicLink()) return false;
  } catch {
    return false;
  }
  const target = readlinkSync(lock);
  const dash = target.lastIndexOf("-");
  const pid = Number(target.slice(dash + 1));
  if (target.slice(0, dash) !== hostname() || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * What the profile never keeps: history (search pages carry the person's name
 * in their address), form and address autofill, saved passwords, and the
 * last session's tabs. Cookies and site storage stay; they are the point.
 * The page cache goes to a throwaway folder (see the launcher).
 */
export const PROFILE_PREFS = {
  history: { saving_disabled: true },
  autofill: { enabled: false, profile_enabled: false, credit_card_enabled: false },
  credentials_enable_service: false,
  profile: { password_manager_enabled: false },
  session: { restore_on_startup: 5 },
  search: { suggest_enabled: false },
  translate: { enabled: false },
} as const;

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

function merge(into: Json, from: Json): Json {
  for (const [k, v] of Object.entries(from)) {
    into[k] = isObject(v) && isObject(into[k]) ? merge(into[k] as Json, v) : isObject(v) ? merge({}, v) : v;
  }
  return into;
}

/** Makes the profile folder and writes PROFILE_PREFS into its preferences, keeping what Chromium saved. */
export function prepareProfile(dir: string) {
  const prefsDir = join(dir, "Default");
  mkdirSync(prefsDir, { recursive: true, mode: 0o700 });
  const file = join(prefsDir, "Preferences");
  let prefs: Json = {};
  if (existsSync(file)) {
    try {
      const saved = JSON.parse(readFileSync(file, "utf8"));
      if (isObject(saved)) prefs = saved;
    } catch {
      // A damaged file: Chromium would reset it too.
    }
  }
  writeFileSync(file, JSON.stringify(merge(prefs, PROFILE_PREFS)), { mode: 0o600 });
}
