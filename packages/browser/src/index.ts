import type { Browser } from "patchright-core";

/**
 * Launches the Chromium that agents browse with, on Patchright, headless (the MCP server
 * runs it headed; see serve.ts). Runs under Bun
 * (verified in the Docker image; see docs/spikes.md). PLAYWRIGHT_CHROMIUM
 * overrides the executable, for machines with their own Chromium.
 */
export async function launchBrowser(): Promise<Browser> {
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM;
  // Loaded on use: Patchright takes a few hundred ms to import, and every `pd` command imports this package.
  const { chromium } = await import("patchright-core");
  return chromium.launch(executablePath ? { executablePath } : {});
}
export * from "./ad-walls";
export * from "./camoufox";
export * from "./engine";
export * from "./home-network";
export * from "./host";
export * from "./live";
export * from "./mcp";
export * from "./person";
export * from "./privacy-signal";
