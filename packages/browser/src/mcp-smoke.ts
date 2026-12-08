#!/usr/bin/env bun
/**
 * Proves agents can browse through the Playwright MCP server under Bun:
 * start it with a saved profile, open a local page, take a screenshot. Also
 * checks the page sees an ordinary browser: not HeadlessChrome, and
 * navigator.webdriver false. Prints JSON; exits 1 on failure.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { playwrightMcpServer } from "./mcp";

const outputDir = mkdtempSync(join(tmpdir(), "pd-mcp-smoke-"));
const profileDir = join(mkdtempSync(join(tmpdir(), "pd-mcp-smoke-profile-")), "profile");
const server = playwrightMcpServer({ outputDir, profileDir });
const client = new Client({ name: "pd-smoke", version: "0" });
const started = performance.now();
await client.connect(new StdioClientTransport({ ...server, env: process.env as Record<string, string> }));
try {
  const { tools } = await client.listTools();
  const page = `data:text/html,${encodeURIComponent(
    `<h1>Jane Doe, 36, Tempe AZ</h1><p id="b"></p>
    <script>b.textContent = "webdriver=" + navigator.webdriver + " headless=" + /Headless/.test(navigator.userAgent)</script>`,
  )}`;
  const nav = await client.callTool({ name: "browser_navigate", arguments: { url: page } });
  const shot = await client.callTool({
    name: "browser_take_screenshot",
    arguments: { type: "png", fullPage: true, filename: join(outputDir, "smoke.png") },
  });
  // The server writes the page snapshot to the output folder and links it.
  const snapshots = readdirSync(outputDir).filter((f) => f.endsWith(".yml"));
  const text = JSON.stringify(nav.content) + snapshots.map((f) => readFileSync(join(outputDir, f), "utf8")).join("");
  const saved = existsSync(join(outputDir, "smoke.png")) || readdirSync(outputDir).some((f) => f.endsWith(".png"));
  const ordinary = text.includes("webdriver=false headless=false");
  const prefs = join(profileDir, "Default", "Preferences");
  const profileSaved = existsSync(prefs) && JSON.parse(readFileSync(prefs, "utf8")).history?.saving_disabled === true;
  const ok = !nav.isError && !shot.isError && text.includes("Jane Doe") && saved && ordinary && profileSaved;
  console.log(
    JSON.stringify({
      ok,
      tools: tools.length,
      screenshotSaved: saved,
      ordinaryBrowser: ordinary,
      profileSaved,
      ms: Math.round(performance.now() - started),
    }),
  );
  if (!ok) {
    console.error(JSON.stringify({ nav: nav.content, shot: shot.content }).slice(0, 2000));
    process.exitCode = 1;
  }
} finally {
  await client.close();
}
