import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BrowserEngine,
  browserProfileDir,
  liveBrowsersDir,
  lockProfile,
  prepareProfile,
  pruneProfile,
} from "@broker-break/core/browser-profile";
import { PdError } from "@broker-break/core/errors";
import type { BrowserContext } from "patchright-core";
import { prepareBrowser } from "./engine";
import { LIVE_BRIDGE, registerLive } from "./live";

const bridge = require(LIVE_BRIDGE) as {
  attach: (page: unknown, opts: { file: string; token: string }) => void;
};

/**
 * The agent's browser, opened for a person from the dashboard: same browser,
 * same saved profile, shown in the live pane. A person passes a site's bot
 * check here once, and the cookie it leaves lets the agent in on later runs.
 * Only one at a time, and not while a run has the profile.
 */
export async function openPersonBrowser(opts: {
  dataDir: string;
  engine: BrowserEngine;
  url: string;
  site: string;
  task: string;
}) {
  const { engine } = opts;
  const profile = browserProfileDir(opts.dataDir, engine);
  const release = lockProfile(profile);
  if (!release) {
    throw new PdError(
      "browser_busy",
      "A run has the agent's browser open. Watch it on the Runs page, or try when it ends.",
    );
  }
  // Undone last to first; each step runs even if one before it fails, and the
  // lock always goes last so a later run never finds the profile held.
  const undo: (() => unknown)[] = [release];
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
    for (const step of undo.reverse()) {
      try {
        await step();
      } catch {}
    }
  };
  // The server stopping shouldn't leave Chromium or Xvfb running, or the profile unpruned.
  const onSignal = (signal: NodeJS.Signals) =>
    void close().finally(() => process.exit(signal === "SIGINT" ? 130 : 143));
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);

  try {
    const scratch = mkdtempSync(join(tmpdir(), "pd-person-browser-"));
    undo.push(() => rmSync(scratch, { recursive: true, force: true }));
    prepareProfile(profile, engine);
    undo.push(() => pruneProfile(profile, engine));
    const { screen, launchOptions } = await prepareBrowser({
      engine,
      dataDir: opts.dataDir,
      profile,
      scratch,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM,
    });
    if (screen) undo.push(() => screen.stop());
    // Both Playwright builds take the same calls; only the browser differs. They load
    // here, not at the top: each takes a few hundred ms, and every `pd` command imports
    // this package.
    const context: BrowserContext =
      engine === "camoufox"
        ? ((await (
            await import("playwright-core-camoufox")
          ).firefox.launchPersistentContext(profile, {
            ...launchOptions,
            viewport: null,
          })) as unknown as BrowserContext)
        : await (await import("patchright-core")).chromium.launchPersistentContext(profile, {
            ...launchOptions,
            viewport: null,
          });
    undo.push(() => context.close());
    const page = context.pages()[0] ?? (await context.newPage());
    await page.waitForFunction("window.outerWidth > 0", null, { timeout: 5000 }).catch(() => {});
    const id = `person-${Date.now().toString(36)}`;
    const live = registerLive(liveBrowsersDir(opts.dataDir), {
      id,
      kind: "person",
      site: opts.site,
      task: opts.task,
      engine,
    });
    undo.push(live.unregister);
    for (const p of context.pages()) bridge.attach(p, live);
    context.on("page", (p) => bridge.attach(p, live));
    page.goto(opts.url).catch(() => {});
    return { id, close };
  } catch (e) {
    await close();
    throw e;
  }
}
