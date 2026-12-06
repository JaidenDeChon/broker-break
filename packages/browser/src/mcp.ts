import { join } from "node:path";

/**
 * The browser tools an agent may use to read and fill pages. Everything else
 * the server offers is left out on purpose: browser_run_code_unsafe and
 * browser_evaluate run code in or beside the server, and the storage, cookie,
 * route and recording tools aren't needed. browser_file_upload is added only
 * by the built-in agent (see packages/cli/src/agent.ts): Playwright limits it
 * to the output folder and workspace, which pd keeps empty except for the
 * current job's files. Playwright calls that limit a guardrail, not a
 * security boundary.
 */
export const SAFE_BROWSER_TOOLS = [
  "browser_navigate",
  "browser_navigate_back",
  "browser_snapshot",
  "browser_take_screenshot",
  "browser_click",
  "browser_type",
  "browser_fill_form",
  "browser_select_option",
  "browser_check",
  "browser_uncheck",
  "browser_press_key",
  "browser_hover",
  "browser_wait_for",
  "browser_handle_dialog",
  "browser_tabs",
  "browser_close",
] as const;

/**
 * How agents get a browser: the Playwright MCP server, run under Bun,
 * headless, with an in-memory profile, pointed at the Chromium in the image.
 * It starts with an empty environment (`env -i`), so a page that tricks the
 * agent still finds no tokens or keys in the server's process.
 */
export function playwrightMcpServer(opts: { outputDir: string; executablePath?: string }) {
  const executablePath = opts.executablePath ?? process.env.PLAYWRIGHT_CHROMIUM;
  const keep = ["PATH", "PLAYWRIGHT_BROWSERS_PATH"].flatMap((k) => (process.env[k] ? [`${k}=${process.env[k]}`] : []));
  return {
    command: "env",
    args: [
      "-i",
      ...keep,
      `HOME=${opts.outputDir}`,
      "bun",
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
