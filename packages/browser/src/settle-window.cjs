// Runs on each new tab before the agent uses it (the MCP server's initPage):
// on a virtual screen the window takes a moment to get its size, and a site's
// script that reads it at first paint would see a 0×0 window, which no
// person's browser has.
module.exports.default = async ({ page }) => {
  await page.waitForFunction(() => window.outerWidth > 0, null, { timeout: 5000 }).catch(() => {});
};
