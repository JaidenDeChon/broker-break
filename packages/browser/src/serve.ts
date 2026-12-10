#!/usr/bin/env bun
/**
 * Starts the Playwright MCP server for one agent run, as a normal browser
 * rather than the easiest one on the web to flag (docs/bot-blocking-plan.md):
 *
 * - full Chromium, headed. Where Linux has no screen, on a virtual one
 *   (Xvfb), since headless Chromium names itself HeadlessChrome;
 * - without the switch that tells every page it's automated
 *   (navigator.webdriver);
 * - with the saved profile when one is given, so cookies from a bot check
 *   passed once carry over. This run holds the profile's lock until it ends;
 *   if another run holds it, this one uses a throwaway profile. The profile
 *   is pruned to cookies, site storage and settings before and after, and
 *   the page cache always goes in a throwaway folder.
 *
 * - registered in --live-dir with a DevTools port on this machine only, so
 *   the dashboard can show it live and the person can take over (live.ts).
 *
 * Usage: serve.ts --output-dir <dir> [--profile <dir>] [--live-dir <dir> [--run <id>]] [--executable-path <file>]
 * Run with an empty environment (see playwrightMcpServer). stdout carries the
 * MCP messages, so nothing else may write to it.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { lockProfile, prepareProfile, pruneProfile } from "@broker-break/core/browser-profile";
import { freePort, registerLive, startVirtualScreen } from "./live";
import { browserLaunch, MCP_CLI } from "./mcp";

const { values } = parseArgs({
  options: {
    "output-dir": { type: "string" },
    profile: { type: "string" },
    "live-dir": { type: "string" },
    run: { type: "string" },
    "executable-path": { type: "string" },
  },
});
const outputDir = values["output-dir"];
if (!outputDir) {
  console.error("serve.ts: --output-dir is required.");
  process.exit(2);
}
mkdirSync(outputDir, { recursive: true, mode: 0o700 });

let profile = values.profile;
const release = profile ? lockProfile(profile) : null;
if (profile && !release) {
  console.error("serve.ts: another run has the saved profile, so this run starts without it.");
  profile = undefined;
}
if (profile) prepareProfile(profile);

const scratch = mkdtempSync(join(tmpdir(), "pd-browser-"));
const launch = browserLaunch({
  platform: process.platform,
  display: Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY),
  xvfb: Bun.which("Xvfb"),
  cacheDir: join(scratch, "cache"),
  executablePath: values["executable-path"],
});

const screen = launch.virtualScreen ? await startVirtualScreen() : null;
const liveDir = values["live-dir"];
const port = liveDir ? await freePort() : null;
const unregister =
  liveDir && port
    ? registerLive(liveDir, { id: `run-${process.pid}-${Date.now().toString(36)}`, port, kind: "run", run: values.run })
    : null;
if (port) launch.launchOptions.args.push(`--remote-debugging-port=${port}`);
const config = join(scratch, "config.json");
writeFileSync(
  config,
  JSON.stringify({
    browser: {
      browserName: "chromium",
      // Never isolated: under Patchright, that mode answers a page's confirm() and
      // prompt() itself before the agent can. Without the saved profile, a
      // throwaway one in the scratch folder, deleted when the run ends.
      userDataDir: profile ?? join(scratch, "profile"),
      launchOptions: launch.launchOptions,
      initPage: [join(import.meta.dir, "settle-window.cjs")],
      // The page fills the window, as in a person's browser, instead of a fixed viewport inside it.
      contextOptions: { viewport: null },
    },
    outputDir,
  }),
  { mode: 0o600 },
);

const child = Bun.spawn(["bun", MCP_CLI, "--config", config], {
  env: { ...process.env, ...(screen ? { DISPLAY: screen.display } : {}) },
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
});
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => child.kill(signal));
const code = await child.exited;
unregister?.();
screen?.stop();
if (profile) pruneProfile(profile);
release?.();
rmSync(scratch, { recursive: true, force: true });
process.exit(code ?? 1);
