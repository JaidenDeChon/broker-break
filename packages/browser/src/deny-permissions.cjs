// Runs on each new tab before the agent uses it (the MCP server's initPage):
// turns down every site's request for a browser permission (notifications,
// location, camera, microphone and the rest), so no permission prompt ever
// shows and nothing can grant one, not the agent and not a click on a site's
// own "Allow" box. Playwright's grantPermissions with an empty list denies
// every permission it doesn't list, for every site, in the browser the run
// started and in Chrome on the person's computer alike. Once per context;
// it never stops the tab from opening.
//
// When it can't, it says why in PD_DENY_NOTE (a file in the run's output
// folder), which the run puts in its log on the dashboard (permissionNote).
"use strict";
const { appendFileSync } = require("node:fs");
const denied = new WeakSet();

module.exports.default = async ({ page }) => {
  const context = page.context();
  if (denied.has(context)) return;
  denied.add(context);
  try {
    await context.grantPermissions([]);
  } catch (e) {
    denied.delete(context);
    const why = e instanceof Error ? e.message : String(e);
    console.error(`deny-permissions: couldn't turn down permissions (${why}).`);
    try {
      if (process.env.PD_DENY_NOTE) appendFileSync(process.env.PD_DENY_NOTE, `${why.split("\n")[0].slice(0, 300)}\n`);
    } catch {}
  }
};
