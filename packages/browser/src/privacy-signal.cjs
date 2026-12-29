// Runs on each new tab of the agent's Chromium (the MCP server's initPage),
// in the browser a run started and in Chrome on the person's computer alike.
// While PD_SIGNAL_FILE exists, every page is told not to sell or share what
// it sees (Global Privacy Control, globalprivacycontrol.org): the Sec-GPC
// header on every request, and navigator.globalPrivacyControl in the page.
//
// pd makes that file when it hands out an opt-out and takes it away for
// other jobs (see privacy-signal.ts), since Chromium has no such setting of
// its own and a bot check could notice what's added here. Camoufox needs none
// of this: Firefox has it built in.
//
// A failure never stops a tab. It says why in PD_SIGNAL_NOTE, which the run
// puts in its log on the dashboard (privacySignalNote).
"use strict";
const { appendFileSync, existsSync, watchFile } = require("node:fs");

const HEADERS = { "Sec-GPC": "1" };
/** How often the file is looked at. An agent takes longer than this between getting a job and opening its page. */
const WATCH_MS = 250;

/** Runs in the page. The way the standard defines it, for pages and their frames. */
function tellPage() {
  Object.defineProperty(Navigator.prototype, "globalPrivacyControl", {
    get: () => true,
    configurable: true,
    enumerable: true,
  });
}

/** Turns the signal on or off for a browser. Changes run one at a time, and only when something changes. */
function signalFor(context, fail) {
  let on = false;
  let script = null;
  let last = Promise.resolve();
  const change = async (wanted) => {
    if (wanted === on) return;
    if (wanted) {
      await context.setExtraHTTPHeaders(HEADERS);
      on = true;
      script = await context.addInitScript(tellPage);
    } else {
      await context.setExtraHTTPHeaders({});
      await script?.dispose();
      script = null;
      on = false;
    }
  };
  return (wanted) => {
    last = last.then(() => change(wanted)).catch(fail);
    return last;
  };
}

function note(e) {
  const why = e instanceof Error ? e.message : String(e);
  console.error(`privacy-signal: couldn't change the privacy signal (${why}).`);
  try {
    if (process.env.PD_SIGNAL_NOTE) appendFileSync(process.env.PD_SIGNAL_NOTE, `${why.split("\n")[0].slice(0, 300)}\n`);
  } catch {}
}

const signals = new WeakMap();

module.exports = { signalFor, tellPage, HEADERS };
module.exports.default = async ({ page }) => {
  const file = process.env.PD_SIGNAL_FILE;
  if (!file) return;
  const context = page.context();
  let set = signals.get(context);
  if (!set) {
    set = signalFor(context, note);
    signals.set(context, set);
    const look = () => void set(existsSync(file));
    // Not persistent: nothing here keeps the browser's process alive.
    const watcher = watchFile(file, { interval: WATCH_MS, persistent: false }, look);
    context.on("close", () => watcher.removeListener("change", look));
  }
  await set(existsSync(file));
};
