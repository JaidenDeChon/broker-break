// The agent's browser tools: the Playwright MCP server, run on Patchright
// (patchright-core), a drop-in Playwright build that leaves out the
// automation traces bot checks look for (like the DevTools Runtime domain).
// In side-by-side tests on people-search sites it got real pages on 41 of 44
// visits, against 25 for plain Playwright (docs/bot-blocking-plan.md).
// Mirrors @playwright/mcp's cli.js.
const { program } = require("patchright-core/lib/utilsBundle");
const { tools } = require("patchright-core/lib/coreBundle");
const { version } = require("@playwright/mcp/package.json");

tools.decorateMCPCommand(program.version(`Version ${version}`).name("Playwright MCP"), version);
void program.parseAsync(process.argv);
