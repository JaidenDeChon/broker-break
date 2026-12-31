// Runs on each new tab of the agent's browser (the MCP server's initPage):
// while the tab is open, hides an ad wall as soon as it covers the page, and
// again each time the site puts it back (overlays.cjs), without the agent
// having to notice it. It works from outside the page, so a site can't tell
// more than that its box isn't showing.
//
// What it hid goes in PD_WALL_NOTE (a file in the run's output folder), which
// the run puts in its log on the dashboard (wallNote in ad-walls.ts). So does
// why it couldn't look, when that's not just a page on its way out.
"use strict";
const { renameSync, writeFileSync } = require("node:fs");
const { hideWall } = require("./overlays.cjs");

/** How often a tab is looked at: a wall is gone before the agent has read the page. */
const LOOK_MS = 1000;
/** What Playwright says when the page left or closed while it was being looked at. */
const PAGE_LEFT =
  /context was destroyed|because of a navigation|has been closed|Cannot find context|frame was detached|crashed/i;

/** For each site: the wall's words, and how many times it was hidden. */
const walls = {};
let problem = null;

function write() {
  if (!process.env.PD_WALL_NOTE) return;
  try {
    // Swapped in whole, so the run never reads half of it.
    const next = `${process.env.PD_WALL_NOTE}.next`;
    writeFileSync(next, JSON.stringify({ walls, problem }), { mode: 0o600 });
    renameSync(next, process.env.PD_WALL_NOTE);
  } catch (e) {
    console.error(`hide-walls: couldn't write its note (${e.message}).`);
  }
}

function hid(page, words) {
  let host = "a page without an address";
  try {
    host = new URL(page.url()).hostname || host;
  } catch {
    // Not an address: the words above say so.
  }
  walls[host] = { words, times: (walls[host]?.times ?? 0) + 1 };
  write();
}

module.exports.default = async ({ page }) => {
  // One look at a time: a page that stopped answering holds the next look until it's left.
  let looking = false;
  const timer = setInterval(async () => {
    if (looking) return;
    looking = true;
    try {
      const out = await hideWall(page);
      if (out?.hidden.length) hid(page, out.hidden[0]);
    } catch (e) {
      const why = e instanceof Error ? e.message.split("\n")[0] : String(e);
      if (!problem && !PAGE_LEFT.test(why)) {
        problem = why;
        write();
      }
    } finally {
      looking = false;
    }
  }, LOOK_MS);
  // Nothing here keeps the browser's process alive.
  timer.unref();
  page.on("close", () => clearInterval(timer));
};
