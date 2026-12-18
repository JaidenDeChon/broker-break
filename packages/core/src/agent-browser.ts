import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { and, eq, isNull } from "drizzle-orm";
import { audit, requirePerson } from "./audit";
import {
  BROWSER_ENGINES,
  type BrowserEngine,
  browserProfileDir,
  lockProfile,
  profileInUse,
  readBrowserEngine,
  writeBrowserEngine,
} from "./browser-profile";
import type { Context } from "./context";
import { task } from "./db/schema";
import { PdError } from "./errors";
import { helperStatus } from "./helper";
import { getSetting, setSetting } from "./settings";

/** The browser the agent uses: Chromium unless a person chose Camoufox in Settings. */
export const getBrowserEngine = (ctx: Pick<Context, "paths">) => readBrowserEngine(ctx.paths.dataDir);

/**
 * A person chooses the agent's browser. `ready` says whether it's there to
 * use (Camoufox is downloaded first). Sites that blocked the old browser are
 * searched again on the next run, since the new one may get in.
 */
export function setBrowserEngine(ctx: Context, engine: BrowserEngine, ready: boolean) {
  requirePerson(ctx.actor, "choose the agent's browser");
  if (!ready) throw new PdError("browser_missing", "Download it first.", { field: "engine" });
  const was = getBrowserEngine(ctx);
  if (was === engine) return { engine };
  writeBrowserEngine(ctx.paths.dataDir, engine);
  ctx.db.transaction((tx) => {
    tx.update(task)
      .set({ retrySoon: true })
      .where(and(eq(task.kind, "search"), isNull(task.doneAt)))
      .run();
    audit(tx, ctx.actor, "browser.engine", "setting", null, { from: was, to: engine });
  });
  return { engine };
}

const ON_HOST = "browser.on_host";

/**
 * "Use Chrome on my computer" (docs/bot-blocking-plan.md, option 6): runs
 * drive a real Chrome on the computer Broker Break runs on, through the
 * helper, instead of the browser in the container. Sites treat it like any
 * person's browser. It has its own profile there, never the person's
 * everyday one, and it's only open while a run is.
 */
export const hostBrowserOn = (ctx: Pick<Context, "db">) => getSetting<boolean>(ctx.db, ON_HOST) === true;

/**
 * A person turns it on or off. Turning it on needs a helper that can do it;
 * the sites that blocked the agent are searched again on the next run.
 */
export function setHostBrowser(ctx: Context, on: boolean, now = new Date()) {
  requirePerson(ctx.actor, "choose where the agent's browser runs");
  if (on === hostBrowserOn(ctx)) return { onHost: on };
  if (on && !helperStatus(ctx, now).hostBrowser) {
    throw new PdError(
      "helper_outdated",
      "This needs the newest Broker Break helper, on a Mac or Windows PC. Update once under Settings > Updates.",
      { field: "onHost" },
    );
  }
  ctx.db.transaction((tx) => {
    setSetting(tx, ON_HOST, on);
    if (on) {
      tx.update(task)
        .set({ retrySoon: true })
        .where(and(eq(task.kind, "search"), isNull(task.doneAt)))
        .run();
    }
    audit(tx, ctx.actor, "browser.on_host", "setting", null, { on });
  });
  return { onHost: on };
}

/** Bytes in a folder, counted without following links. */
function folderBytes(dir: string): number {
  let total = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) total += folderBytes(p);
    else if (e.isFile()) total += statSync(p).size;
  }
  return total;
}

/** What Settings shows about the agent browser's saved profiles, together. */
export function describeBrowserProfile(ctx: Context) {
  const dirs = BROWSER_ENGINES.map((e) => browserProfileDir(ctx.paths.dataDir, e)).filter((d) => existsSync(d));
  return {
    saved: dirs.length > 0,
    bytes: dirs.reduce((n, d) => n + folderBytes(d), 0),
    inUse: dirs.some((d) => profileInUse(d)),
  };
}

/**
 * Forgets every site's cookies and storage in the agent browser. Sites then
 * see a new visitor and may ask for their bot checks again. Only a person
 * does this, and not while a run has the browser open.
 */
export function forgetBrowserProfile(ctx: Context) {
  requirePerson(ctx.actor, "clear the agent browser's cookies");
  const dirs = BROWSER_ENGINES.map((e) => browserProfileDir(ctx.paths.dataDir, e));
  const releases: (() => void)[] = [];
  try {
    for (const dir of dirs) {
      const release = lockProfile(dir);
      if (!release)
        throw new PdError("browser_busy", "A run has the agent's browser open. Try again when it finishes.");
      releases.push(release);
    }
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  } finally {
    for (const r of releases) r();
  }
  audit(ctx.db, ctx.actor, "browser.profile.forget", "setting", null);
  return { forgotten: true };
}
