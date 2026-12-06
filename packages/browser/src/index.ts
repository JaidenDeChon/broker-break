import { type Browser, chromium } from "playwright";

/**
 * Launches the headless Chromium that agents browse with. Runs under Bun
 * (verified in the Docker image; see docs/spikes.md). PLAYWRIGHT_CHROMIUM
 * overrides the executable, for machines with their own Chromium.
 */
export function launchBrowser(): Promise<Browser> {
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM;
  return chromium.launch(executablePath ? { executablePath } : {});
}
export * from "./mcp";
