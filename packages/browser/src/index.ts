import { type Browser, chromium } from "patchright-core";

/**
 * Launches the Chromium that agents browse with, on Patchright, headless (the MCP server
 * runs it headed; see serve.ts). Runs under Bun
 * (verified in the Docker image; see docs/spikes.md). PLAYWRIGHT_CHROMIUM
 * overrides the executable, for machines with their own Chromium.
 */
export function launchBrowser(): Promise<Browser> {
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM;
  return chromium.launch(executablePath ? { executablePath } : {});
}
export * from "./camoufox";
export * from "./engine";
export * from "./live";
export * from "./mcp";
export * from "./person";
