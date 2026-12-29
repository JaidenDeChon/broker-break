#!/usr/bin/env bun
/**
 * Proves agents can browse through the Playwright MCP server under Bun: start
 * it, open a local page, take a screenshot, and answer a confirm() dialog.
 * Also checks the page sees an ordinary browser (not headless, and
 * navigator.webdriver false), that it refuses addresses that aren't web
 * pages or are on the home network (home-network-smoke.ts tries every kind),
 * and that the dashboard's live view streams the page and its clicks reach it. Runs twice: with the saved profile, and
 * without one (as a run does while another holds the profile).
 *
 * Chromium by default; with --camoufox, downloads Camoufox into a scratch
 * data folder first (about 650 MB) and runs on it.
 * Prints JSON; exits 1 on failure.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BrowserEngine,
  browserProfileDir,
  CAMOUFOX_IDENTITY,
  liveBrowsersDir,
  lockProfile,
  writeBrowserEngine,
} from "@broker-break/core/browser-profile";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { installCamoufox } from "./camoufox";
import { homeNetworkNote } from "./home-network";
import { type Frame, listLive, watchLive } from "./live";
import { playwrightMcpServer } from "./mcp";

const { REFUSED, NOT_OPENED } = require("./web-only.cjs") as { REFUSED: string; NOT_OPENED: { home: string } };

/** Nothing listens there. It's refused before anyone finds out. */
const HOME_ADDRESS = "https://127.0.0.1:44300/";

const engine: BrowserEngine = process.argv.includes("--camoufox") ? "camoufox" : "chromium";
const dataDir = mkdtempSync(join(tmpdir(), "pd-mcp-smoke-data-"));
if (engine === "camoufox") {
  await installCamoufox(dataDir, (p) => console.error(`camoufox: ${p.phase} ${p.done}/${p.total}`));
  writeBrowserEngine(dataDir, "camoufox");
}

/** The live view: waits for a picture of the page, then clicks at (x, y) in it. */
async function viaLiveView(click: { x: number; y: number }) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const b = listLive(liveBrowsersDir(dataDir))[0];
    if (b) {
      try {
        let frame: Frame | null = null;
        const live = await watchLive(
          b,
          (f) => {
            frame = f;
          },
          () => {},
        );
        while (!frame && Date.now() < deadline) await Bun.sleep(100);
        if (frame) live.input({ type: "click", ...click });
        await Bun.sleep(500);
        live.stop();
        return frame !== null;
      } catch {}
    }
    await Bun.sleep(250);
  }
  return false;
}

async function smoke(withProfile: boolean) {
  const outputDir = mkdtempSync(join(tmpdir(), "pd-mcp-smoke-"));
  const profile = browserProfileDir(dataDir, engine);
  // Another run holding the profile: this one starts on a throwaway one.
  const held = withProfile ? null : lockProfile(profile);
  const server = playwrightMcpServer({ outputDir, dataDir, liveDir: liveBrowsersDir(dataDir), run: "smoke" });
  const client = new Client({ name: "pd-smoke", version: "0" });
  const started = performance.now();
  await client.connect(new StdioClientTransport({ ...server, env: process.env as Record<string, string> }));
  try {
    const { tools } = await client.listTools();
    // The top-left quarter is a button the live view clicks.
    const page = `data:text/html,${encodeURIComponent(
      `<button id="live" style="position:fixed;inset:0 50% 50% 0" onclick="this.textContent='live=clicked'">live</button>
      <div style="margin-top:60vh"><h1>Jane Doe, 36, Tempe AZ</h1><p id="b"></p>
      <button onclick="c.textContent='confirm='+confirm('Remove?')">Remove</button><p id="c"></p></div>
      <script>b.textContent = "webdriver=" + navigator.webdriver + " headless=" + /Headless/.test(navigator.userAgent)</script>`,
    )}`;
    const nav = await client.callTool({ name: "browser_navigate", arguments: { url: page } });
    const shot = await client.callTool({
      name: "browser_take_screenshot",
      arguments: { type: "png", fullPage: true, filename: join(outputDir, "smoke.png") },
    });
    const streamed = await viaLiveView({ x: 0.25, y: 0.25 });
    // The server writes page snapshots to the output folder and links them.
    const text = (...extra: unknown[]) =>
      JSON.stringify([nav.content, ...extra]) +
      readdirSync(outputDir)
        .filter((f) => f.endsWith(".yml"))
        .map((f) => readFileSync(join(outputDir, f), "utf8"))
        .join("");
    // The page's confirm() waits for the agent's answer; nothing answers it first.
    const before = await client.callTool({ name: "browser_snapshot", arguments: {} });
    const ref = text(before.content).match(/button "Remove" \[ref=(\w+)\]/)?.[1];
    await client.callTool({ name: "browser_click", arguments: { element: "Remove", target: ref } });
    const dialog = await client.callTool({ name: "browser_handle_dialog", arguments: { accept: true } });
    const after = await client.callTool({ name: "browser_snapshot", arguments: {} });
    // The guard on what the browser opens is in place, in a new tab too.
    const settings = { url: "about:config" };
    const refusals = [
      await client.callTool({ name: "browser_navigate", arguments: settings }),
      await client.callTool({ name: "browser_tabs", arguments: { action: "new", ...settings } }),
    ];
    const webOnly = refusals.every((r) => r.isError && JSON.stringify(r.content).includes(REFUSED));
    // So is the gate: an address of this machine isn't opened, the agent hears why, and the run's log will too.
    const home = await client.callTool({ name: "browser_navigate", arguments: { url: HOME_ADDRESS } });
    const homeClosed =
      Boolean(home.isError) &&
      JSON.stringify(home.content).includes(NOT_OPENED.home) &&
      homeNetworkNote(outputDir) !== null;
    const saved = existsSync(join(outputDir, "smoke.png")) || readdirSync(outputDir).some((f) => f.endsWith(".png"));
    const ordinary = text().includes("webdriver=false headless=false");
    const confirmed = !dialog.isError && text(after.content).includes("confirm=true");
    const liveClicked = streamed && text(after.content).includes("live=clicked");
    await client.close();
    // What the profile kept: Chromium's settings that turn history off, or Camoufox's fingerprint.
    const prefs = join(profile, "Default", "Preferences");
    const profileSaved = !withProfile
      ? true
      : engine === "camoufox"
        ? existsSync(join(profile, CAMOUFOX_IDENTITY)) && existsSync(join(profile, "cookies.sqlite"))
        : existsSync(prefs) && JSON.parse(readFileSync(prefs, "utf8")).history?.saving_disabled === true;
    const ok =
      !nav.isError &&
      !shot.isError &&
      text().includes("Jane Doe") &&
      saved &&
      ordinary &&
      confirmed &&
      liveClicked &&
      webOnly &&
      homeClosed &&
      profileSaved;
    const result = {
      ok,
      engine,
      withProfile,
      tools: tools.length,
      screenshotSaved: saved,
      ordinaryBrowser: ordinary,
      dialogAnswered: confirmed,
      liveView: streamed,
      liveClick: liveClicked,
      webOnly,
      homeClosed,
      profileSaved,
      ms: Math.round(performance.now() - started),
    };
    if (!ok) console.error(JSON.stringify({ nav: nav.content, dialog: dialog.content }).slice(0, 2000));
    return result;
  } finally {
    await client.close();
    held?.();
  }
}

try {
  const results = [await smoke(true), await smoke(false)];
  console.log(JSON.stringify(results));
  if (!results.every((r) => r.ok)) process.exitCode = 1;
} finally {
  rmSync(dataDir, { recursive: true, force: true });
}
