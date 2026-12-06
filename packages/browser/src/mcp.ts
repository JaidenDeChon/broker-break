import { join } from "node:path";

/**
 * How agents get a browser: the Playwright MCP server, run under Bun,
 * headless, with an in-memory profile, pointed at the Chromium in the image.
 */
export function playwrightMcpServer(opts: { outputDir: string; executablePath?: string }) {
  const executablePath = opts.executablePath ?? process.env.PLAYWRIGHT_CHROMIUM;
  return {
    command: "bun",
    args: [
      join(import.meta.dir, "..", "..", "..", "node_modules", "@playwright", "mcp", "cli.js"),
      "--headless",
      "--browser",
      "chromium",
      "--isolated",
      "--no-sandbox",
      "--output-dir",
      opts.outputDir,
      ...(executablePath ? ["--executable-path", executablePath] : []),
    ],
  };
}
