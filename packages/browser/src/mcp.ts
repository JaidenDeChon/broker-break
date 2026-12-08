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

/** The Playwright MCP server's entry point. */
export const MCP_CLI = join(import.meta.dir, "..", "..", "..", "node_modules", "@playwright", "mcp", "cli.js");

/** The launcher that starts it for a run (see serve.ts). */
const SERVE = join(import.meta.dir, "serve.ts");

/** The virtual screen's size: a common laptop screen, not a server's default. */
const SCREEN = { width: 1920, height: 1080 };

/**
 * How the agent's Chromium starts. Headed wherever there's a screen, or a
 * virtual one (xvfb-run) on Linux without one; headless only as a last
 * resort, since headless Chromium names itself HeadlessChrome. Never with
 * --enable-automation, which tells every page it's automated.
 */
export function browserLaunch(env: {
  platform: NodeJS.Platform;
  display: boolean;
  xvfbRun: string | null;
  cacheDir: string;
  executablePath?: string;
}) {
  const virtual = env.platform === "linux" && !env.display && env.xvfbRun !== null;
  const headless = env.platform === "linux" && !env.display && !virtual;
  return {
    /** What the server is started under: the virtual screen, if one is needed. */
    prefix: virtual
      ? [env.xvfbRun as string, "-a", "-s", `-screen 0 ${SCREEN.width}x${SCREEN.height}x24 -nolisten tcp`]
      : [],
    headless,
    launchOptions: {
      headless,
      ...(env.executablePath ? { executablePath: env.executablePath } : {}),
      ignoreDefaultArgs: ["--enable-automation"],
      args: [
        "--disable-blink-features=AutomationControlled",
        `--disk-cache-dir=${env.cacheDir}`,
        `--window-size=${SCREEN.width},${SCREEN.height}`,
        "--window-position=0,0",
        "--no-first-run",
        "--no-default-browser-check",
      ],
    },
  };
}

/**
 * How agents get a browser: the Playwright MCP server, run under Bun by
 * serve.ts, with the household's saved profile when `profileDir` is given,
 * pointed at the Chromium in the image. It starts with an empty environment
 * (`env -i`), so a page that tricks the agent still finds no tokens or keys
 * in the server's process.
 */
export function playwrightMcpServer(opts: { outputDir: string; profileDir?: string; executablePath?: string }) {
  const executablePath = opts.executablePath ?? process.env.PLAYWRIGHT_CHROMIUM;
  const keep = ["PATH", "PLAYWRIGHT_BROWSERS_PATH", "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR"].flatMap((k) =>
    process.env[k] ? [`${k}=${process.env[k]}`] : [],
  );
  return {
    command: "env",
    args: [
      "-i",
      ...keep,
      `HOME=${opts.outputDir}`,
      "bun",
      SERVE,
      "--output-dir",
      opts.outputDir,
      ...(opts.profileDir ? ["--profile", opts.profileDir] : []),
      ...(executablePath ? ["--executable-path", executablePath] : []),
    ],
  };
}
