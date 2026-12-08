#!/usr/bin/env bun
/**
 * Starts the Playwright MCP server for one agent run, as a normal browser
 * rather than the easiest one on the web to flag (docs/bot-blocking-plan.md):
 *
 * - full Chromium, headed. Where Linux has no screen, under a virtual one
 *   (xvfb-run), since headless Chromium names itself HeadlessChrome;
 * - without the switch that tells every page it's automated
 *   (navigator.webdriver);
 * - with the saved profile when one is given, so cookies from a bot check
 *   passed once carry over. If another run has it open, this run uses a
 *   throwaway one instead. The page cache always goes in a throwaway folder.
 *
 * Usage: serve.ts --output-dir <dir> [--profile <dir>] [--executable-path <file>]
 * Run with an empty environment (see playwrightMcpServer).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { prepareProfile, profileInUse } from "@broker-break/core/browser-profile";
import { browserLaunch, MCP_CLI } from "./mcp";

const { values } = parseArgs({
  options: {
    "output-dir": { type: "string" },
    profile: { type: "string" },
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
if (profile && profileInUse(profile)) {
  console.error("serve.ts: another run has the saved profile open, so this run starts without it.");
  profile = undefined;
}
if (profile) prepareProfile(profile);

const scratch = mkdtempSync(join(tmpdir(), "pd-browser-"));
const launch = browserLaunch({
  platform: process.platform,
  display: Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY),
  xvfbRun: Bun.which("xvfb-run"),
  cacheDir: join(scratch, "cache"),
  executablePath: values["executable-path"],
});
const config = join(scratch, "config.json");
writeFileSync(
  config,
  JSON.stringify({
    browser: {
      browserName: "chromium",
      ...(profile ? { userDataDir: profile } : { isolated: true }),
      launchOptions: launch.launchOptions,
      // The page fills the window, as in a person's browser, instead of a fixed viewport inside it.
      contextOptions: { viewport: null },
    },
    outputDir,
  }),
  { mode: 0o600 },
);

const child = Bun.spawn([...launch.prefix, "bun", MCP_CLI, "--config", config], {
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
});
const stop = () => child.kill();
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
process.on("SIGHUP", stop);
const code = await child.exited;
rmSync(scratch, { recursive: true, force: true });
process.exit(code);
