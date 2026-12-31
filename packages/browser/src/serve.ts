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
 * - opening web pages only, whatever address it's asked for (web-only.cjs);
 * - reaching sites on the internet only, never this machine or the home
 *   network, whatever a page or a redirect points at (home-network.ts);
 * - turning down every site's request for a permission (notifications,
 *   location, camera, microphone; see deny-permissions.cjs), so no prompt
 *   shows and nothing can allow one;
 * - hiding ad walls ("View a short ad to unlock this page") by itself, each
 *   time one comes up (hide-walls.cjs);
 * - telling sites not to sell or share data (Global Privacy Control): for the
 *   whole run in Camoufox with --privacy-signal, and in Chromium only during
 *   opt-outs (see privacy-signal.ts);
 * - registered in --live-dir, with a bridge on this machine only (see
 *   live-bridge.cjs), so the dashboard can show it live and the person can
 *   take over.
 *
 * With --cdp-endpoint it starts no browser: it drives the Chrome the helper
 * opened on the person's computer ("Use Chrome on my computer"), which keeps
 * its own profile there, and closes it when the run ends. That Chrome's gate
 * is the run's (host-browser.ts in the CLI), since Chrome opens before this.
 *
 * Usage: serve.ts --output-dir <dir> [--data-dir <dir>] [--live-dir <dir> [--run <id>]]
 *   [--privacy-signal] [--executable-path <file> | --cdp-endpoint <ws url>]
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
} from "@broker-break/core/browser-profile";
import { HIDE_WALLS_SCRIPT, WALL_NOTE } from "./ad-walls";
import { agentEngine, prepareBrowser } from "./engine";
import { GATE_NOTE } from "./home-network";
import { closeHostBrowser } from "./host";
import { LIVE_BRIDGE, registerLive } from "./live";
import { DENY_NOTE, MCP_CLI } from "./mcp";
import { PRIVACY_SIGNAL_FILE, PRIVACY_SIGNAL_NOTE, PRIVACY_SIGNAL_SCRIPT } from "./privacy-signal";

const { values } = parseArgs({
  options: {
    "output-dir": { type: "string" },
    "data-dir": { type: "string" },
    "live-dir": { type: "string" },
    run: { type: "string" },
    "executable-path": { type: "string" },
    "cdp-endpoint": { type: "string" },
    "privacy-signal": { type: "boolean" },
  },
});
const outputDir = values["output-dir"];
if (!outputDir) {
  console.error("serve.ts: --output-dir is required.");
  process.exit(2);
}
mkdirSync(outputDir, { recursive: true, mode: 0o700 });
const dataDir = values["data-dir"];
const scratch = mkdtempSync(join(tmpdir(), "pd-browser-"));

/** Takes the browser's profile and gets it ready to start; every step is undone by `undo`. */
async function setUp(engine: BrowserEngine) {
  const undo: (() => unknown)[] = [];
  let profile = dataDir ? browserProfileDir(dataDir, engine) : undefined;
  const release = profile ? lockProfile(profile) : null;
  if (profile && !release) {
    console.error("serve.ts: another run has the saved profile, so this run starts without it.");
    profile = undefined;
  }
  if (release) undo.push(release);
  if (profile) {
    const p = profile;
    prepareProfile(p, engine);
    undo.unshift(() => pruneProfile(p, engine));
  }
  const userDataDir = profile ?? join(scratch, `profile-${engine}`);
  const cleanup = async () => {
    for (const step of undo) await step();
  };
  try {
    const b = await prepareBrowser({
      engine,
      dataDir: dataDir ?? scratch,
      profile: userDataDir,
      scratch,
      executablePath: values["executable-path"],
      privacySignal: values["privacy-signal"],
      gate: { notesIn: outputDir },
    });
    undo.unshift(b.stop);
    return { engine, userDataDir, ...b, cleanup };
  } catch (e) {
    await cleanup();
    throw e;
  }
}

const cdpEndpoint = values["cdp-endpoint"];
const chosen = dataDir ? agentEngine(dataDir) : "chromium";
const browser = cdpEndpoint
  ? null
  : await setUp(chosen).catch(async (e: Error) => {
      if (chosen === "chromium") throw e;
      console.error(`serve.ts: Camoufox couldn't start (${e.message}), so this run uses Chromium.`);
      return setUp("chromium");
    });
const engine: BrowserEngine = browser?.engine ?? "chromium";

const liveDir = values["live-dir"];
const live = liveDir
  ? registerLive(liveDir, {
      id: `run-${process.pid}-${Date.now().toString(36)}`,
      kind: "run",
      run: values.run,
      engine,
    })
  : null;

/** The server's environment when it drives Chrome on the computer: this one's, without the live view's secrets. */
function hostEnv() {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("PD_LIVE_")) env[k] = v;
  return env;
}

const config = join(scratch, "config.json");
writeFileSync(
  config,
  JSON.stringify({
    browser: {
      browserName: engine === "camoufox" ? "firefox" : "chromium",
      ...(browser
        ? {
            // Never isolated: under Patchright, that mode answers a page's confirm() and
            // prompt() itself before the agent can. Without the saved profile, a
            // throwaway one in the scratch folder, deleted when the run ends.
            userDataDir: browser.userDataDir,
            launchOptions: browser.launchOptions,
          }
        : { cdpEndpoint }),
      // web-only and deny-permissions first: only web pages open, and no site gets a permission, whichever browser this is.
      initPage: [
        join(import.meta.dir, "web-only.cjs"),
        join(import.meta.dir, "deny-permissions.cjs"),
        join(import.meta.dir, "settle-window.cjs"),
        HIDE_WALLS_SCRIPT,
        ...(engine === "chromium" ? [PRIVACY_SIGNAL_SCRIPT] : []),
        ...(live ? [LIVE_BRIDGE] : []),
      ],
      // The page fills the window, as in a person's browser, instead of a fixed viewport inside it.
      contextOptions: { viewport: null },
    },
    outputDir,
  }),
  { mode: 0o600 },
);

// The browser gets browser.env, without the live view's secrets; only the server has them.
const child = Bun.spawn(["bun", MCP_CLI, "--config", config], {
  env: {
    ...(browser?.env ?? hostEnv()),
    PD_BROWSER_ENGINE: engine,
    PD_GATE_NOTE: join(outputDir, GATE_NOTE),
    PD_DENY_NOTE: join(outputDir, DENY_NOTE),
    PD_WALL_NOTE: join(outputDir, WALL_NOTE),
    PD_SIGNAL_FILE: join(outputDir, PRIVACY_SIGNAL_FILE),
    PD_SIGNAL_NOTE: join(outputDir, PRIVACY_SIGNAL_NOTE),
    ...(live ? { PD_LIVE_FILE: live.file, PD_LIVE_TOKEN: live.token } : {}),
  },
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
});
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => child.kill(signal));
const code = await child.exited;
live?.unregister();
await browser?.cleanup();
// Chrome on the computer stays open after the server lets go of it, so it's closed here.
if (cdpEndpoint) await closeHostBrowser(cdpEndpoint);
rmSync(scratch, { recursive: true, force: true });
process.exit(code ?? 1);
