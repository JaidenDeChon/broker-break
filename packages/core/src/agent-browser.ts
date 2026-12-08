import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { audit, requirePerson } from "./audit";
import { browserProfileDir, lockProfile, profileInUse } from "./browser-profile";
import type { Context } from "./context";
import { PdError } from "./errors";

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

/** What Settings shows about the agent browser's saved profile. */
export function describeBrowserProfile(ctx: Context) {
  const dir = browserProfileDir(ctx.paths.dataDir);
  const exists = existsSync(dir);
  return { saved: exists, bytes: exists ? folderBytes(dir) : 0, inUse: exists && profileInUse(dir) };
}

/**
 * Forgets every site's cookies and storage in the agent browser. Sites then
 * see a new visitor and may ask for their bot checks again. Only a person
 * does this, and not while a run has the browser open.
 */
export function forgetBrowserProfile(ctx: Context) {
  requirePerson(ctx.actor, "clear the agent browser's cookies");
  const dir = browserProfileDir(ctx.paths.dataDir);
  const release = lockProfile(dir);
  if (!release) throw new PdError("browser_busy", "A run has the agent's browser open. Try again when it finishes.");
  try {
    rmSync(dir, { recursive: true, force: true });
  } finally {
    release();
  }
  audit(ctx.db, ctx.actor, "browser.profile.forget", "setting", null);
  return { forgotten: true };
}
