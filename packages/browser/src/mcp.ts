import { existsSync, readFileSync } from "node:fs";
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
  "browser_press_key",
  "browser_hover",
  "browser_wait_for",
  "browser_handle_dialog",
  "browser_tabs",
  "browser_close",
] as const;

/** The file in a run's output folder where deny-permissions.cjs says why it couldn't turn permissions down. */
export const DENY_NOTE = ".permissions-not-denied";

/**
 * Why the run's browser couldn't turn down sites' permission requests itself,
 * as a run-log note, or null when it could. The browser's own settings still
 * turn down notification, location, camera and microphone prompts then.
 */
export function permissionNote(outputDir: string): { summary: string; body: string } | null {
  const file = join(outputDir, DENY_NOTE);
  if (!existsSync(file)) return null;
  const why = [...new Set(readFileSync(file, "utf8").split("\n").filter(Boolean))].slice(0, 3).join("\n");
  return {
    summary: "The browser couldn't turn down every site's permission requests itself",
    body: `Its settings still turn down requests to show notifications or use your location, camera or microphone. What went wrong:\n${why}`,
  };
}

/** The Playwright MCP server's entry point, on Patchright or Camoufox's Playwright (see mcp-cli.cjs). */
export const MCP_CLI = join(import.meta.dir, "mcp-cli.cjs");

/** The launcher that starts it for a run (see serve.ts). */
const SERVE = join(import.meta.dir, "serve.ts");

/** The virtual screen's size: the most common laptop screen, not a server's default. */
export const SCREEN = { width: 1366, height: 768 };

/**
 * How the agent's Chromium starts, under Patchright. Headed wherever there's
 * a screen, or a virtual one (Xvfb) on Linux without one; headless only as a
 * last resort, since headless Chromium names itself HeadlessChrome and
 * Patchright's own tests find headless far easier to flag. Patchright already
 * drops --enable-automation and turns off AutomationControlled; it's said
 * here too so plain Playwright would behave the same.
 */
export function browserLaunch(env: {
  platform: NodeJS.Platform;
  display: boolean;
  xvfb: string | null;
  cacheDir: string;
  executablePath?: string;
}) {
  const noScreen = env.platform === "linux" && !env.display;
  const virtualScreen = noScreen && env.xvfb !== null;
  const headless = noScreen && !virtualScreen;
  return {
    virtualScreen,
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
        // A permission prompt (notifications, location, camera...) is turned down instead of shown.
        "--deny-permission-prompts",
      ],
    },
  };
}

/**
 * How agents get a browser: the Playwright MCP server, run under Bun by
 * serve.ts, with the household's saved profiles when `dataDir` is given, on
 * the browser the household chose there when the run starts: the Chromium in
 * the image, or Camoufox. It starts with an empty environment (`env -i`), so
 * a page that tricks the agent still finds no tokens or keys in the server's
 * process.
 */
export function playwrightMcpServer(opts: {
  outputDir: string;
  dataDir?: string;
  /** Where to register the browser for the dashboard's live view, and the run it belongs to. */
  liveDir?: string;
  run?: string;
  executablePath?: string;
  /**
   * Chrome on the person's computer to drive instead (see host-browser.ts in
   * the CLI): its DevTools address. The saved profile and the virtual screen
   * aren't used then; Chrome keeps its own profile on that computer.
   */
  cdpEndpoint?: string;
  /** Tell sites not to sell or share data for the whole run, in Camoufox (see privacy-signal.ts). */
  privacySignal?: boolean;
}) {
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
      ...(opts.dataDir ? ["--data-dir", opts.dataDir] : []),
      ...(opts.liveDir ? ["--live-dir", opts.liveDir] : []),
      ...(opts.liveDir && opts.run ? ["--run", opts.run] : []),
      ...(opts.privacySignal ? ["--privacy-signal"] : []),
      ...(opts.cdpEndpoint
        ? ["--cdp-endpoint", opts.cdpEndpoint]
        : executablePath
          ? ["--executable-path", executablePath]
          : []),
    ],
  };
}
