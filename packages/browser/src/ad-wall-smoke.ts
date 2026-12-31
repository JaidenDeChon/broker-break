#!/usr/bin/env bun
/**
 * Proves the agent's browser gets past ad walls by itself, through the
 * Playwright MCP server a run uses: pages that copy the walls people-search
 * sites put up ("Unlock more content / View a short ad"), in the ways they're
 * built, one of them put back by the page each time it goes. Also that what
 * the agent may need stays up (a form, a bot check, a cookie banner to turn
 * down), that clear_overlays takes the rest, and that a wall can be put back
 * to watch its ad.
 *
 * Chromium by default; with --camoufox, downloads Camoufox into a scratch
 * data folder first. Prints JSON; exits 1 on failure.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BrowserEngine, liveBrowsersDir, writeBrowserEngine } from "@broker-break/core/browser-profile";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { wallNotes } from "./ad-walls";
import { installCamoufox } from "./camoufox";
import { clearLiveOverlays, listLive, showLiveWall } from "./live";
import { playwrightMcpServer } from "./mcp";

const engine: BrowserEngine = process.argv.includes("--camoufox") ? "camoufox" : "chromium";
const dataDir = mkdtempSync(join(tmpdir(), "pd-wall-smoke-data-"));
const outputDir = mkdtempSync(join(tmpdir(), "pd-wall-smoke-"));
if (engine === "camoufox") {
  await installCamoufox(dataDir, () => {});
  writeBrowserEngine(dataDir, "camoufox");
}

const COVER = "position:fixed;inset:0;z-index:9";
const BOX = "width:500px;margin:200px auto;padding:20px;background:#fff";
const WALL = `<h2>Unlock more content</h2><p>Take action to continue accessing the content on this site</p>
  <button onclick="location.hash = 'ad_playing'">View a short ad</button>`;
const DIMMED = `<div style="${COVER};background:rgba(0,0,0,.6)"></div>`;
/** A results page with something laid over it. The button in its middle counts clicks. */
const results = (over: string, script = "") => `<body style="overflow:hidden;margin:0"><main><h1>Found 1 match</h1>
  <button style="position:absolute;top:45vh;left:45vw" onclick="n.textContent='opened=yes'">Open the listing</button>
  <p id="n"></p><p style="height:3000px">Jane Doe, 36, Tempe AZ</p></main>${over}<script>${script}</script>`;

/** The wall as Google's is built: a cover that holds the box, and a backdrop. */
const COVERED = `<div id="wall" style="${COVER}">${DIMMED}<div role="dialog" style="${BOX};position:relative;z-index:10">${WALL}</div></div>`;
/** Shows the wall again whenever it's hidden, and makes a new one when it's gone. */
const PUT_BACK = `const html = wall.outerHTML; let left = 5;
  setInterval(() => { const w = document.getElementById("wall");
    if (left && (!w || getComputedStyle(w).display === "none")) { left--; w?.remove(); document.body.insertAdjacentHTML("beforeend", html); } }, 300);`;

/** Pages whose wall goes by itself. */
const WALLS = {
  covered: results(COVERED),
  putBack: results(COVERED, PUT_BACK),
  modalDialog: results(`<dialog id="d">${WALL}</dialog>`, "d.showModal()"),
  webComponent: results(
    `<ad-wall></ad-wall>`,
    `document.querySelector("ad-wall").attachShadow({ mode: "open" }).innerHTML = ${JSON.stringify(COVERED)}`,
  ),
};
/** Pages where the box over the page stays, and the words that show it did. */
const KEPT = {
  form: {
    page: results(`<div style="${COVER}"><div style="${BOX}">See ads or type an email <input></div></div>`),
    words: "or type an email",
  },
  botCheck: {
    page: results(
      `<div style="${COVER}"><div style="${BOX}">Turn off your ad blocker<iframe src="data:text/html,hi#recaptcha"></iframe></div></div>`,
    ),
    words: "Turn off your ad blocker",
  },
  cookies: {
    page: results(`<div style="${COVER}"><div style="${BOX}">We use cookies<button>Reject</button></div></div>`),
    words: "We use cookies",
  },
};

const client = new Client({ name: "pd-wall-smoke", version: "0" });
const server = playwrightMcpServer({ outputDir, dataDir, liveDir: liveBrowsersDir(dataDir), run: "smoke" });
const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r = await client.callTool({ name, arguments: args });
  const said = (r.content as { type: string; text?: string }[]).map((c) => c.text ?? "").join("\n");
  if (r.isError) throw new Error(`${name}: ${said}`);
  return said;
};
const snapshot = () => call("browser_snapshot");
const open = (html: string) => call("browser_navigate", { url: `data:text/html,${encodeURIComponent(html)}` });
const live = () => {
  const b = listLive(liveBrowsersDir(dataDir))[0];
  if (!b) throw new Error("No live browser.");
  return b;
};

/** Long enough for a wall to be put back a few times and hidden again. */
const SETTLE_MS = 9_000;
/** Longer than the time between two looks. */
const LOOK_MS = 2_500;
const AD = "View a short ad";

/** Whether the agent can read the page and press what the wall covered. */
async function usable() {
  const page = await snapshot();
  const target = page.match(/button "Open the listing" \[ref=(\w+)\]/)?.[1];
  if (page.includes(AD) || !target) return false;
  await call("browser_click", { element: "Open the listing", target });
  return (await snapshot()).includes("opened=yes");
}

const checks: Record<string, boolean> = {};
try {
  await client.connect(new StdioClientTransport({ ...server, env: process.env as Record<string, string> }));
  for (const [name, html] of Object.entries(WALLS)) {
    await open(html);
    await Bun.sleep(name === "putBack" ? SETTLE_MS : LOOK_MS);
    checks[name] = await usable();
  }
  for (const [name, { page, words }] of Object.entries(KEPT)) {
    await open(page);
    await Bun.sleep(LOOK_MS);
    checks[`${name}Stays`] = (await snapshot()).includes(words);
  }
  // The cookie banner is still up: the agent asks, and it goes.
  const cleared = await clearLiveOverlays(live());
  checks.agentClears = cleared.hidden.some((h) => h.includes("We use cookies")) && (await usable());

  await open(WALLS.covered);
  await Bun.sleep(LOOK_MS);
  const back = await showLiveWall(live());
  await Bun.sleep(LOOK_MS);
  const wall = await snapshot();
  checks.wallPutBack = back && wall.includes(AD);
  // Pressed, it stays while its ad plays.
  await call("browser_click", { element: AD, target: wall.match(/button "View a short ad" \[ref=(\w+)\]/)?.[1] });
  await Bun.sleep(LOOK_MS);
  checks.staysForItsAd = (await snapshot()).includes(AD);
  await clearLiveOverlays(live());
  checks.andCleared = await usable();
  checks.nothingToPutBack = !(await open(results("")).then(() => showLiveWall(live())));

  const [note] = wallNotes(outputDir);
  checks.noted = Boolean(note?.summary.startsWith("Hid the ad wall") && note.body?.includes("It came back"));
} finally {
  await client.close();
  const ok = Object.values(checks).length > 0 && Object.values(checks).every(Boolean);
  console.log(JSON.stringify({ ok, engine, checks, notes: wallNotes(outputDir) }));
  if (!ok) process.exitCode = 1;
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(outputDir, { recursive: true, force: true });
}
