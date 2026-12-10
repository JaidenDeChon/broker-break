// The agent's browser tools: the Playwright MCP server, which lives in
// playwright-core, run on one of two Playwright builds (see serve.ts):
//
// - Chromium (the default): on Patchright (patchright-core), a drop-in
//   Playwright build that leaves out the automation traces bot checks look
//   for (like the DevTools Runtime domain). In side-by-side tests on
//   people-search sites it got real pages on 41 of 44 visits, against 25 for
//   plain Playwright (docs/bot-blocking-plan.md).
// - Camoufox (PD_BROWSER_ENGINE=camoufox): on the older playwright-core that
//   Camoufox's automation protocol is pinned to (playwright-core-camoufox).
//
// Mirrors @playwright/mcp's cli.js.
const core = process.env.PD_BROWSER_ENGINE === "camoufox" ? "playwright-core-camoufox" : "patchright-core";
const { program } = require(`${core}/lib/utilsBundle`);
const { tools } = require(`${core}/lib/coreBundle`);
const { version } = require("@playwright/mcp/package.json");

tools.decorateMCPCommand(program.version(`Version ${version}`).name("Playwright MCP"), version);
void program.parseAsync(process.argv);
