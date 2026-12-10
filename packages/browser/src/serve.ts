#!/usr/bin/env bun
/**
 * Starts the Playwright MCP server for one agent run, as a normal browser
 * rather than the easiest one on the web to flag (docs/bot-blocking-plan.md):
 *
 * - the household's choice of browser: full Chromium on Patchright, or
 *   Camoufox (a Firefox made to pass bot checks) when it's downloaded;
 * - headed. Where Linux has no screen, on a virtual one (Xvfb), since
 *   headless browsers are far easier to flag;
 * - without the switch that tells every page it's automated
 *   (navigator.webdriver);
 * - with the browser's saved profile in --data-dir when given, so cookies
 *   from a bot check passed once carry over. This run holds the profile's
 *   lock until it ends; if
 *   another run holds it, this one uses a throwaway profile. The profile is
 *   pruned to cookies, site storage and settings before and after, and the
 *   page cache always goes in a throwaway folder;
 * - registered in --live-dir, with a bridge on this machine only (see
 *   live-bridge.cjs), so the dashboard can show it live and the person can
 *   take over.
 *
 * Usage: serve.ts --output-dir <dir> [--data-dir <dir>] [--live-dir <dir> [--run <id>]]
 *   [--executable-path <file>]
 * Run with an empty environment (see playwrightMcpServer). stdout carries the
 * MCP messages, so nothing else may write to it.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  type BrowserEngine,
  browserProfileDir,
  lockProfile,
  prepareProfile,
  pruneProfile,
  readBrowserEngine,
} from "@broker-break/core/browser-profile";
import { CAMOUFOX_SCREEN, camoufoxExecutable, camoufoxLaunch } from "./camoufox";
import { freePort, LIVE_BRIDGE, liveToken, registerLive, startVirtualScreen } from "./live";
import { browserLaunch, MCP_CLI } from "./mcp";

const { values } = parseArgs({
  options: {
    "output-dir": { type: "string" },
    "live-dir": { type: "string" },
    run: { type: "string" },
    "executable-path": { type: "string" },
    "data-dir": { type: "string" },
  },
});
const outputDir = values["output-dir"];
if (!outputDir) {
  console.error("serve.ts: --output-dir is required.");
  process.exit(2);
}
mkdirSync(outputDir, { recursive: true, mode: 0o700 });

const dataDir = values["data-dir"];
let engine: BrowserEngine = dataDir ? readBrowserEngine(dataDir) : "chromium";
if (engine === "camoufox" && !(dataDir && camoufoxExecutable(dataDir))) {
  console.error("serve.ts: Camoufox isn't downloaded, so this run uses Chromium.");
  engine = "chromium";
}

let profile = dataDir ? browserProfileDir(dataDir, engine) : undefined;
const release = profile ? lockProfile(profile) : null;
if (profile && !release) {
  console.error("serve.ts: another run has the saved profile, so this run starts without it.");
  profile = undefined;
}
if (profile) prepareProfile(profile, engine);

const scratch = mkdtempSync(join(tmpdir(), "pd-browser-"));
const userDataDir = profile ?? join(scratch, "profile");
const launch = browserLaunch({
  platform: process.platform,
  display: Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY),
  xvfb: Bun.which("Xvfb"),
  cacheDir: join(scratch, "cache"),
  executablePath: values["executable-path"],
});

const screen = launch.virtualScreen
  ? await startVirtualScreen(engine === "camoufox" ? CAMOUFOX_SCREEN : undefined)
  : null;
const display = screen ? { DISPLAY: screen.display } : {};
const liveDir = values["live-dir"];
const live = liveDir ? { port: await freePort(), token: liveToken() } : null;
const unregister =
  liveDir && live
    ? registerLive(liveDir, {
        id: `run-${process.pid}-${Date.now().toString(36)}`,
        kind: "run",
        run: values.run,
        ...live,
      })
    : null;

const launchOptions =
  engine === "camoufox" && dataDir
    ? await camoufoxLaunch({
        dataDir,
        profile: userDataDir,
        headless: launch.launchOptions.headless,
        cacheDir: join(scratch, "cache"),
        env: Object.fromEntries(
          Object.entries({ ...process.env, ...display }).filter((e): e is [string, string] => e[1] !== undefined),
        ),
      })
    : launch.launchOptions;

const config = join(scratch, "config.json");
writeFileSync(
  config,
  JSON.stringify({
    browser: {
      browserName: engine === "camoufox" ? "firefox" : "chromium",
      // Never isolated: under Patchright, that mode answers a page's confirm() and
      // prompt() itself before the agent can. Without the saved profile, a
      // throwaway one in the scratch folder, deleted when the run ends.
      userDataDir,
      launchOptions,
      initPage: [join(import.meta.dir, "settle-window.cjs"), ...(live ? [LIVE_BRIDGE] : [])],
      // The page fills the window, as in a person's browser, instead of a fixed viewport inside it.
      contextOptions: { viewport: null },
    },
    outputDir,
  }),
  { mode: 0o600 },
);

const child = Bun.spawn(["bun", MCP_CLI, "--config", config], {
  env: {
    ...process.env,
    ...display,
    PD_BROWSER_ENGINE: engine,
    ...(live ? { PD_LIVE_PORT: String(live.port), PD_LIVE_TOKEN: live.token } : {}),
  },
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
});
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => child.kill(signal));
const code = await child.exited;
unregister?.();
screen?.stop();
if (profile) pruneProfile(profile, engine);
release?.();
rmSync(scratch, { recursive: true, force: true });
process.exit(code ?? 1);
