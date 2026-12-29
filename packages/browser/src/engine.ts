import { join } from "node:path";
import { type BrowserEngine, readBrowserEngine } from "@broker-break/core/browser-profile";
import { CAMOUFOX_SCREEN, camoufoxExecutable, camoufoxLaunch } from "./camoufox";
import { type GateOptions, startGate, throughGate } from "./home-network";
import { startVirtualScreen } from "./live";
import { browserLaunch } from "./mcp";
import { withPrivacySignal } from "./privacy-signal";

/** The browser runs use: the household's choice, when it's there to use (Camoufox is downloaded first). */
export function agentEngine(dataDir: string): BrowserEngine {
  return readBrowserEngine(dataDir) === "camoufox" && camoufoxExecutable(dataDir) ? "camoufox" : "chromium";
}

/**
 * What a browser needs to start, for a run (serve.ts) or a person (person.ts):
 * the virtual screen where Linux has none, its environment (without the live
 * view's secrets), the gate that keeps it off the home network, and
 * Playwright's launch options for that browser.
 * Undo with `stop()`; that's done here if the options can't be made.
 */
export async function prepareBrowser(opts: {
  engine: BrowserEngine;
  dataDir: string;
  /** The profile folder; Camoufox keeps its fingerprint there. */
  profile: string;
  /** A throwaway folder for the page cache. */
  scratch: string;
  executablePath?: string;
  /** Tell sites not to sell or share data, through Camoufox's own setting. Chromium's is added per job (privacy-signal.ts). */
  privacySignal?: boolean;
  gate?: GateOptions;
}) {
  const cacheDir = join(opts.scratch, "cache");
  const launch = browserLaunch({
    platform: process.platform,
    display: Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY),
    xvfb: Bun.which("Xvfb"),
    cacheDir,
    executablePath: opts.executablePath,
  });
  const screen = launch.virtualScreen
    ? await startVirtualScreen(opts.engine === "camoufox" ? CAMOUFOX_SCREEN : undefined)
    : null;
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("PD_LIVE_")) env[k] = v;
  if (screen) env.DISPLAY = screen.display;
  let gate: Awaited<ReturnType<typeof startGate>> | undefined;
  const stop = async () => {
    screen?.stop();
    await gate?.close();
  };
  try {
    gate = await startGate(opts.gate);
    if (opts.engine !== "camoufox") {
      return { env, stop, launchOptions: throughGate(opts.engine, { ...launch.launchOptions, env }, gate) };
    }
    const camoufox = await camoufoxLaunch({
      dataDir: opts.dataDir,
      profile: opts.profile,
      headless: launch.launchOptions.headless,
      cacheDir,
      env,
    });
    const options = opts.privacySignal ? withPrivacySignal(camoufox) : camoufox;
    return { env, stop, launchOptions: throughGate(opts.engine, options, gate) };
  } catch (e) {
    await stop();
    throw e;
  }
}
