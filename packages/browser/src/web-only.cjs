// Runs on each new tab before the agent uses it (the MCP server's initPage):
// keeps the agent's browser to web pages. An agent asks for addresses in
// words a page may have put in its mouth, so only the kinds of address its
// jobs need open: http and https, a blank tab, and a page written into the
// address itself. Anything else is refused with a reason the agent can read.
// The server has a check of its own for some of these; this one doesn't
// depend on how it reads an address, for either browser.
//
// It also says in plain words why an address didn't open. The gate that keeps
// the browser off the home network (home-network.ts) notes its reason in
// PD_GATE_NOTE, where the browser itself only says that a proxy refused.
"use strict";
const { readFileSync } = require("node:fs");

const OPENS = new Set(["http:", "https:", "data:"]);
const BLANK = "about:blank";
const REFUSED = "The agent's browser opens web pages only (http or https).";
const NOT_OPENED = {
  home: "Not opened: it's an address on this computer or the home network, and the agent's browser opens sites on the internet only. Go on without it.",
  not_found: "This site wasn't found: its name has no address.",
  no_answer: "This site didn't answer.",
};

const isWebPage = (address) => {
  const url = URL.parse(String(address));
  return url !== null && (OPENS.has(url.protocol) || url.href === BLANK);
};

/** The gate's notes so far, one line for each address it didn't open. */
function gateNotes() {
  try {
    return readFileSync(process.env.PD_GATE_NOTE, "utf8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

/** How either browser says that the gate didn't connect it. */
const GATE_ERROR = /ERR_TUNNEL|ERR_PROXY|ERROR_PROXY/;

/** Why the page didn't open, from what the gate noted meanwhile. The last note: a redirect's end, not its start. */
const reasonSince = (count) => NOT_OPENED[gateNotes().slice(count).at(-1)?.split(" ")[0]];

module.exports.isWebPage = isWebPage;
module.exports.REFUSED = REFUSED;
module.exports.NOT_OPENED = NOT_OPENED;

// The server opens every address through the tab's goto. If a tab can't be guarded, this throws, and the tab isn't used.
module.exports.default = async ({ page }) => {
  const goto = page.goto.bind(page);
  page.goto = async (address, options) => {
    if (!isWebPage(address)) throw new Error(REFUSED);
    const noted = gateNotes().length;
    try {
      return await goto(address, options);
    } catch (e) {
      const why = GATE_ERROR.test(String(e)) && reasonSince(noted);
      throw why ? new Error(why, { cause: e }) : e;
    }
  };
};
