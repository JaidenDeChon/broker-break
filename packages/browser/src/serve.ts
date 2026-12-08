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
 * Usage: serve.ts --output-dir <dir> [--profile <dir>] [--executable-path <file>]
 * Run with an empty environment (see playwrightMcpServer). stdout carries the
 * MCP messages, so nothing else may write to it.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { lockProfile, prepareProfile, pruneProfile } from "@broker-break/core/browser-profile";
import { browserLaunch, MCP_CLI, SCREEN } from "./mcp";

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

/** Starts Xvfb on a free display and waits until it takes connections. */
async function virtualScreen() {
  const x = Bun.spawn(
    ["Xvfb", "-displayfd", "1", "-nolisten", "tcp", "-screen", "0", `${SCREEN.width}x${SCREEN.height}x24`],
    { stdin: "ignore", stdout: "pipe", stderr: "ignore" },
  );
  const reader = x.stdout.getReader();
  let text = "";
  while (!text.includes("\n")) {
    const { value, done } = await reader.read();
    if (done) throw new Error("Xvfb didn't start.");
    text += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  return { x, display: `:${text.trim()}` };
}

const screen = launch.virtualScreen ? await virtualScreen() : null;
const config = join(scratch, "config.json");
writeFileSync(
  config,
  JSON.stringify({
    browser: {
      browserName: "chromium",
      ...(profile ? { userDataDir: profile } : { isolated: true }),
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
screen?.x.kill();
if (profile) pruneProfile(profile);
release?.();
rmSync(scratch, { recursive: true, force: true });
process.exit(code ?? 1);
