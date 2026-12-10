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
import { type BrowserContext, chromium } from "patchright-core";
import { firefox } from "playwright-core-camoufox";
import { CAMOUFOX_SCREEN, camoufoxLaunch } from "./camoufox";
import { freePort, LIVE_BRIDGE, liveToken, registerLive, startVirtualScreen } from "./live";
import { browserLaunch } from "./mcp";

const bridge = require(LIVE_BRIDGE) as {
  attach: (page: unknown, opts: { port: number; token: string }) => void;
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
    const launch = browserLaunch({
      platform: process.platform,
      display: Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY),
      xvfb: Bun.which("Xvfb"),
      cacheDir: join(scratch, "cache"),
      executablePath: process.env.PLAYWRIGHT_CHROMIUM,
    });
    const screen = launch.virtualScreen
      ? await startVirtualScreen(engine === "camoufox" ? CAMOUFOX_SCREEN : undefined)
      : null;
    if (screen) undo.push(() => screen.stop());
    const env = { ...process.env, ...(screen ? { DISPLAY: screen.display } : {}) } as Record<string, string>;
    // Both Playwright builds take the same calls; only the browser differs.
    const context: BrowserContext =
      engine === "camoufox"
        ? ((await firefox.launchPersistentContext(profile, {
            ...(await camoufoxLaunch({
              dataDir: opts.dataDir,
              profile,
              headless: launch.launchOptions.headless,
              cacheDir: join(scratch, "cache"),
              env,
            })),
            viewport: null,
          })) as unknown as BrowserContext)
        : await chromium.launchPersistentContext(profile, { ...launch.launchOptions, viewport: null, env });
    undo.push(() => context.close());
    const page = context.pages()[0] ?? (await context.newPage());
    await page.waitForFunction("window.outerWidth > 0", null, { timeout: 5000 }).catch(() => {});
    const id = `person-${Date.now().toString(36)}`;
    const live = { port: await freePort(), token: liveToken() };
    for (const p of context.pages()) bridge.attach(p, live);
    context.on("page", (p) => bridge.attach(p, live));
    undo.push(
      registerLive(liveBrowsersDir(opts.dataDir), { id, kind: "person", site: opts.site, task: opts.task, ...live }),
    );
    page.goto(opts.url).catch(() => {});
    return { id, close };
  } catch (e) {
    await close();
    throw e;
  }
}
