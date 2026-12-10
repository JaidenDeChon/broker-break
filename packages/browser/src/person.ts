import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  browserProfileDir,
  liveBrowsersDir,
  lockProfile,
  prepareProfile,
  pruneProfile,
} from "@broker-break/core/browser-profile";
import { PdError } from "@broker-break/core/errors";
import { type BrowserContext, chromium } from "playwright";
import { findHostChrome, openHostTab } from "./host";
import { freePort, registerLive, startVirtualScreen } from "./live";
import { browserLaunch } from "./mcp";

/**
 * The agent's browser, opened for a person from the dashboard: same Chromium,
 * same saved profile, shown in the live pane. A person passes a site's bot
 * check here once, and the cookie it leaves lets the agent in on later runs.
 * Only one at a time, and not while a run has the profile. With Chrome open
 * on the person's computer (host.ts), a tab there instead.
 */
export async function openPersonBrowser(opts: { dataDir: string; url: string; site: string; task: string }) {
  // Chrome on the person's computer: the page opens there, in its own profile,
  // where a check they pass leaves its cookie for the agent's next run.
  const chrome = await findHostChrome();
  if (chrome) {
    const tab = await openHostTab(chrome, opts.url);
    const id = `person-${Date.now().toString(36)}`;
    const unregister = registerLive(liveBrowsersDir(opts.dataDir), {
      id,
      host: chrome.host,
      port: chrome.port,
      target: tab.target,
      kind: "person",
      site: opts.site,
      task: opts.task,
    });
    let closed = false;
    return {
      id,
      close: async () => {
        if (closed) return;
        closed = true;
        unregister();
        await tab.close();
      },
    };
  }
  const profile = browserProfileDir(opts.dataDir);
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
    prepareProfile(profile);
    undo.push(() => pruneProfile(profile));
    const launch = browserLaunch({
      platform: process.platform,
      display: Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY),
      xvfb: Bun.which("Xvfb"),
      cacheDir: join(scratch, "cache"),
      executablePath: process.env.PLAYWRIGHT_CHROMIUM,
    });
    const screen = launch.virtualScreen ? await startVirtualScreen() : null;
    if (screen) undo.push(() => screen.stop());
    const port = await freePort();
    const context: BrowserContext = await chromium.launchPersistentContext(profile, {
      ...launch.launchOptions,
      args: [...launch.launchOptions.args, `--remote-debugging-port=${port}`],
      viewport: null,
      env: { ...process.env, ...(screen ? { DISPLAY: screen.display } : {}) },
    });
    undo.push(() => context.close());
    const page = context.pages()[0] ?? (await context.newPage());
    await page.waitForFunction("window.outerWidth > 0", null, { timeout: 5000 }).catch(() => {});
    const id = `person-${Date.now().toString(36)}`;
    undo.push(
      registerLive(liveBrowsersDir(opts.dataDir), { id, port, kind: "person", site: opts.site, task: opts.task }),
    );
    page.goto(opts.url).catch(() => {});
    return { id, close };
  } catch (e) {
    await close();
    throw e;
  }
}
