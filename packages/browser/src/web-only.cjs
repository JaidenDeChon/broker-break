// Runs on each new tab before the agent uses it (the MCP server's initPage):
// keeps the agent's browser to web pages. An agent asks for addresses in
// words a page may have put in its mouth, so only the kinds of address its
// jobs need open: http and https, a blank tab, and a page written into the
// address itself. Anything else is refused with a reason the agent can read.
// The server has a check of its own for some of these; this one doesn't
// depend on how it reads an address, for either browser.
"use strict";

const OPENS = new Set(["http:", "https:", "data:"]);
const BLANK = "about:blank";
const REFUSED = "The agent's browser opens web pages only (http or https).";

const isWebPage = (address) => {
  const url = URL.parse(String(address));
  return url !== null && (OPENS.has(url.protocol) || url.href === BLANK);
};

module.exports.isWebPage = isWebPage;
module.exports.REFUSED = REFUSED;

// The server opens every address through the tab's goto. If a tab can't be guarded, this throws, and the tab isn't used.
module.exports.default = async ({ page }) => {
  const goto = page.goto.bind(page);
  page.goto = async (address, options) => {
    if (!isWebPage(address)) throw new Error(REFUSED);
    return goto(address, options);
  };
};
