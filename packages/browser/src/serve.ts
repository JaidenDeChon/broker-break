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
 * When Chrome from the helper (host-helper.ts) is open on the person's computer,
 * the run drives that instead (host.ts), and none of the above applies: it
 * has its own profile and a real screen.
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
import { findHostChrome, resetHostTabs } from "./host";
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

const liveDir = values["live-dir"];
const liveId = `run-${process.pid}-${Date.now().toString(36)}`;

let profile = values.profile;
// One run at a time drives the agent's browser, whichever it is: a second run
// at once gets a throwaway profile in the container.
const release = profile ? lockProfile(profile) : null;
if (profile && !release) {
  console.error("serve.ts: another run has the agent's browser, so this run starts without it.");
  profile = undefined;
}
const hostChrome = release ? await findHostChrome() : null;
if (hostChrome) {
  const scratch = mkdtempSync(join(tmpdir(), "pd-browser-"));
  const config = join(scratch, "config.json");
  writeFileSync(
    config,
    JSON.stringify({ browser: { browserName: "chromium", cdpEndpoint: hostChrome.endpoint }, outputDir }),
    { mode: 0o600 },
  );
  const target = await resetHostTabs(hostChrome).catch(() => undefined);
  const unregister = liveDir
    ? registerLive(liveDir, {
        id: liveId,
        host: hostChrome.host,
        port: hostChrome.port,
        ...(target ? { target } : {}),
        kind: "run",
        run: values.run,
      })
    : null;
  const code = await runServer(config, {});
  unregister?.();
  await resetHostTabs(hostChrome).catch(() => {});
  release?.();
  rmSync(scratch, { recursive: true, force: true });
  process.exit(code);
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
const port = liveDir ? await freePort() : null;
const unregister = liveDir && port ? registerLive(liveDir, { id: liveId, port, kind: "run", run: values.run }) : null;
if (port) launch.launchOptions.args.push(`--remote-debugging-port=${port}`);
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

const code = await runServer(config, screen ? { DISPLAY: screen.display } : {});
unregister?.();
screen?.stop();
if (profile) pruneProfile(profile);
release?.();
rmSync(scratch, { recursive: true, force: true });
process.exit(code);

/** Runs the MCP server on stdin/stdout until it exits; passes signals on. */
async function runServer(config: string, env: Record<string, string>) {
  const child = Bun.spawn(["bun", MCP_CLI, "--config", config], {
    env: { ...process.env, ...env },
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => child.kill(signal));
  return (await child.exited) ?? 1;
}
