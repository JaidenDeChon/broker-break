import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

/** Where each open agent browser registers itself, so the dashboard can show it live. */
export const liveBrowsersDir = (dataDir: string) => join(dataDir, "live-browsers");

/** The lock a run holds for as long as it may use the profile: "<pid> <start time>". */
const lockFile = (dir: string) => `${dir}.lock`;

/** When a process started, from /proc where there is one, so a reused pid doesn't pass for the holder. */
export function startTime(pid: number): string {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? "-";
  } catch {
    return "-";
  }
}

/** True while the process that wrote "<pid> <start time>" is still the one running. */
export function processAlive(holder: string): boolean {
  const [pidText, started] = holder.trim().split(" ");
  const pid = Number(pidText);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  return startTime(pid) === started;
}

/** This process, as processAlive reads it. */
export const thisProcess = () => `${process.pid} ${startTime(process.pid)}`;

function holderAlive(dir: string): boolean {
  try {
    return processAlive(readFileSync(lockFile(dir), "utf8"));
  } catch {
    return false;
  }
}

/** True while a run holds the profile. */
export const profileInUse = (dir: string) => holderAlive(dir);

/**
 * Takes the profile for this process. Returns the release, or null when a
 * live run already holds it. A lock left by a run that died is taken over.
 */
export function lockProfile(dir: string): (() => void) | null {
  const file = lockFile(dir);
  mkdirSync(join(dir, ".."), { recursive: true });
  for (let i = 0; i < 2; i++) {
    try {
      writeFileSync(file, thisProcess(), { flag: "wx", mode: 0o600 });
      return () => rmSync(file, { force: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST" || holderAlive(dir)) return null;
      rmSync(file, { force: true });
    }
  }
  return null;
}

/**
 * What the profile keeps between runs: cookies, site storage and settings.
 * Everything else Chromium writes (the last session's tabs, caches, favicons,
 * visited links, service workers) can hold the addresses of search pages,
 * which carry the person's name, so it's removed before and after each run.
 */
const KEEP = new Set(["Local State", "Default"]);
const KEEP_DEFAULT = new Set(["Cookies", "Cookies-journal", "Local Storage", "Preferences", "Secure Preferences"]);

export function pruneProfile(dir: string) {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (!KEEP.has(name)) rmSync(join(dir, name), { recursive: true, force: true });
  }
  const own = join(dir, "Default");
  if (!existsSync(own)) return;
  for (const name of readdirSync(own)) {
    if (!KEEP_DEFAULT.has(name)) rmSync(join(own, name), { recursive: true, force: true });
  }
}

/**
 * What the profile never keeps: history (search pages carry the person's name
 * in their address), form and address autofill, saved passwords, and the
 * last session's tabs. Cookies and site storage stay; they are the point.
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

/** Prunes the profile and writes PROFILE_PREFS into its preferences, keeping what Chromium saved. */
export function prepareProfile(dir: string) {
  pruneProfile(dir);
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
