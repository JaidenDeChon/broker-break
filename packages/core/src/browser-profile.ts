import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The agent browser's saved profile: one folder in the data volume, so a bot
 * check a site let us past keeps its cookie between runs instead of every run
 * arriving as a brand-new visitor. Only node built-ins here: the browser's MCP
 * launcher imports this with an empty environment.
 */

/**
 * The browsers the agent can use: Chromium on Patchright, which comes with
 * Broker Break, and Camoufox (a Firefox made to pass bot checks), which a
 * person downloads from Settings. Each keeps its own profile: the two can't
 * read each other's cookies.
 */
export const BROWSER_ENGINES = ["chromium", "camoufox"] as const;
export type BrowserEngine = (typeof BROWSER_ENGINES)[number];

/** Each browser's profile folder inside the data folder. */
const PROFILE_DIRS: Record<BrowserEngine, string> = {
  chromium: "browser-profile",
  camoufox: "browser-profile-camoufox",
};

export const browserProfileDir = (dataDir: string, engine: BrowserEngine = "chromium") =>
  join(dataDir, PROFILE_DIRS[engine]);

/** Where Camoufox is downloaded to (CAMOUFOX_INSTALL_DIR). */
export const camoufoxDir = (dataDir: string) => join(dataDir, "browsers", "camoufox");

/**
 * Which browser the household chose, kept as a word in the data folder
 * rather than in the vault, so the browser's launcher (serve.ts), which has
 * no key, reads it when each run starts.
 */
const engineFile = (dataDir: string) => join(dataDir, "browsers", "engine");

export function readBrowserEngine(dataDir: string): BrowserEngine {
  try {
    const v = readFileSync(engineFile(dataDir), "utf8").trim();
    return (BROWSER_ENGINES as readonly string[]).includes(v) ? (v as BrowserEngine) : "chromium";
  } catch {
    return "chromium";
  }
}

export function writeBrowserEngine(dataDir: string, engine: BrowserEngine) {
  mkdirSync(join(dataDir, "browsers"), { recursive: true });
  writeFileSync(engineFile(dataDir), engine, { mode: 0o644 });
}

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
 * Everything else the browser writes (the last session's tabs, caches,
 * favicons, history, service workers) can hold the addresses of search pages,
 * which carry the person's name, so it's removed before and after each run.
 * Each entry is a folder's names to keep, and what to keep inside the
 * folders among them that are listed too ("*": any one folder).
 */
type Keep = { names: Set<string>; inside?: Record<string, Keep> };
const keep = (names: string[], inside?: Record<string, Keep>): Keep => ({ names: new Set(names), inside });

/** Saved with Camoufox's profile, so it looks like the same computer on every run. */
export const CAMOUFOX_IDENTITY = ".pd-identity.json";

const KEEP: Record<BrowserEngine, Keep> = {
  chromium: keep(["Local State", "Default"], {
    Default: keep(["Cookies", "Cookies-journal", "Local Storage", "Preferences", "Secure Preferences"]),
  }),
  // Firefox: cookies, local storage (storage/default/<site>/ls), and site permissions.
  camoufox: keep(
    [CAMOUFOX_IDENTITY, "cookies.sqlite", "cookies.sqlite-wal", "permissions.sqlite", "storage", "storage.sqlite"],
    {
      storage: keep(["default"], {
        default: keep(["*"], { "*": keep([".metadata-v2", "ls"]) }),
      }),
    },
  ),
};

function prune(dir: string, k: Keep) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, e.name);
    const any = k.names.has("*") && e.isDirectory();
    if (!any && !k.names.has(e.name)) rmSync(path, { recursive: true, force: true });
    else {
      const inner = k.inside?.[any ? "*" : e.name];
      if (inner && e.isDirectory()) prune(path, inner);
    }
  }
}

export function pruneProfile(dir: string, engine: BrowserEngine = "chromium") {
  if (existsSync(dir)) prune(dir, KEEP[engine]);
}

/**
 * What the profile never keeps: history (search pages carry the person's name
 * in their address), form and address autofill, saved passwords, and the
 * last session's tabs. Cookies and site storage stay; they are the point.
 */
/**
 * The permissions a site asks the person for, by Chromium's names, that the
 * agent's browser always turns down. The launch flag --deny-permission-prompts
 * and deny-permissions.cjs (in the browser package) turn down the rest.
 */
export const BLOCKED_PERMISSIONS = [
  "notifications",
  "geolocation",
  "media_stream_camera",
  "media_stream_mic",
  "midi_sysex",
  "clipboard",
  "idle_detection",
  "window_placement",
  "local_fonts",
] as const;

export const PROFILE_PREFS = {
  history: { saving_disabled: true },
  autofill: { enabled: false, profile_enabled: false, credit_card_enabled: false },
  credentials_enable_service: false,
  profile: {
    password_manager_enabled: false,
    // 2 is "block": sites can't ask to show notifications or use the location, camera or microphone.
    default_content_setting_values: Object.fromEntries(BLOCKED_PERMISSIONS.map((p) => [p, 2])),
  },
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

/** The same for Firefox, given to Camoufox when it starts. */
export const FIREFOX_PROFILE_PREFS = {
  "places.history.enabled": false,
  "browser.formfill.enable": false,
  "signon.rememberSignons": false,
  "signon.autofillForms": false,
  "extensions.formautofill.addresses.enabled": false,
  "extensions.formautofill.creditCards.enabled": false,
  "browser.sessionstore.resume_from_crash": false,
  "browser.sessionstore.max_tabs_undo": 0,
  "browser.search.suggest.enabled": false,
  "browser.urlbar.suggest.searches": false,
  "browser.translations.automaticallyPopup": false,
  // 2 is "block": no notification, location, camera, microphone or VR requests.
  "permissions.default.desktop-notification": 2,
  "permissions.default.geo": 2,
  "permissions.default.camera": 2,
  "permissions.default.microphone": 2,
  "permissions.default.xr": 2,
} as const;

/**
 * Global Privacy Control in Camoufox. Firefox has it built in, so it sends the
 * header and answers navigator.globalPrivacyControl by itself, as it would for
 * any person who turned it on.
 */
export const FIREFOX_PRIVACY_SIGNAL_PREFS = {
  "privacy.globalprivacycontrol.enabled": true,
  "privacy.globalprivacycontrol.functionality.enabled": true,
} as const;

/** Takes out any permission a site was given before, so the blocks above hold everywhere. */
function forgetPermissions(prefs: Json) {
  const exceptions = (prefs.profile as Json | undefined)?.content_settings as Json | undefined;
  const saved = exceptions?.exceptions;
  if (!isObject(saved)) return;
  for (const p of BLOCKED_PERMISSIONS) delete saved[p];
}

/**
 * Prunes the profile and, for Chromium, writes PROFILE_PREFS into its
 * preferences, keeping what Chromium saved. Camoufox gets its settings when
 * it starts (FIREFOX_PROFILE_PREFS).
 */
export function prepareProfile(dir: string, engine: BrowserEngine = "chromium") {
  if (engine === "camoufox") {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    pruneProfile(dir, engine);
    return;
  }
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
  forgetPermissions(prefs);
  writeFileSync(file, JSON.stringify(merge(prefs, PROFILE_PREFS)), { mode: 0o600 });
}
