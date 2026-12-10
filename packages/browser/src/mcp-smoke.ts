#!/usr/bin/env bun
/**
 * Proves agents can browse through the Playwright MCP server (on Patchright)
 * under Bun: start it, open a local page, take a screenshot, and answer a
 * confirm() dialog. Also checks the page sees an ordinary browser: not
 * HeadlessChrome, and navigator.webdriver false. Runs twice: with a saved
 * profile, and without one (as a run does while another holds the profile).
 * Prints JSON; exits 1 on failure.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { playwrightMcpServer } from "./mcp";

async function smoke(withProfile: boolean) {
  const outputDir = mkdtempSync(join(tmpdir(), "pd-mcp-smoke-"));
  const profileDir = join(mkdtempSync(join(tmpdir(), "pd-mcp-smoke-profile-")), "profile");
  const server = playwrightMcpServer({ outputDir, ...(withProfile ? { profileDir } : {}) });
  const client = new Client({ name: "pd-smoke", version: "0" });
  const started = performance.now();
  await client.connect(new StdioClientTransport({ ...server, env: process.env as Record<string, string> }));
  try {
    const { tools } = await client.listTools();
    const page = `data:text/html,${encodeURIComponent(
      `<h1>Jane Doe, 36, Tempe AZ</h1><p id="b"></p><button onclick="c.textContent='confirm='+confirm('Remove?')">Remove</button><p id="c"></p>
      <script>b.textContent = "webdriver=" + navigator.webdriver + " headless=" + /Headless/.test(navigator.userAgent)</script>`,
    )}`;
    const nav = await client.callTool({ name: "browser_navigate", arguments: { url: page } });
    const shot = await client.callTool({
      name: "browser_take_screenshot",
      arguments: { type: "png", fullPage: true, filename: join(outputDir, "smoke.png") },
    });
    // The server writes page snapshots to the output folder and links them.
    const text = (...extra: unknown[]) =>
      JSON.stringify([nav.content, ...extra]) +
      readdirSync(outputDir)
        .filter((f) => f.endsWith(".yml"))
        .map((f) => readFileSync(join(outputDir, f), "utf8"))
        .join("");
    // The page's confirm() waits for the agent's answer; nothing answers it first.
    await client.callTool({ name: "browser_snapshot", arguments: {} });
    const ref = text().match(/button "Remove" \[ref=(\w+)\]/)?.[1];
    await client.callTool({ name: "browser_click", arguments: { element: "Remove", target: ref } });
    const dialog = await client.callTool({ name: "browser_handle_dialog", arguments: { accept: true } });
    const after = await client.callTool({ name: "browser_snapshot", arguments: {} });
    const saved = existsSync(join(outputDir, "smoke.png")) || readdirSync(outputDir).some((f) => f.endsWith(".png"));
    const ordinary = text().includes("webdriver=false headless=false");
    const confirmed = !dialog.isError && text(after.content).includes("confirm=true");
    const prefs = join(profileDir, "Default", "Preferences");
    const profileSaved =
      !withProfile || (existsSync(prefs) && JSON.parse(readFileSync(prefs, "utf8")).history?.saving_disabled === true);
    const ok =
      !nav.isError && !shot.isError && text().includes("Jane Doe") && saved && ordinary && confirmed && profileSaved;
    const result = {
      ok,
      withProfile,
      tools: tools.length,
      screenshotSaved: saved,
      ordinaryBrowser: ordinary,
      dialogAnswered: confirmed,
      profileSaved,
      ms: Math.round(performance.now() - started),
    };
    if (!ok)
      console.error(JSON.stringify({ nav: nav.content, shot: shot.content, dialog: dialog.content }).slice(0, 2000));
    return result;
  } finally {
    await client.close();
  }
}

const results = [await smoke(true), await smoke(false)];
console.log(JSON.stringify(results));
if (!results.every((r) => r.ok)) process.exitCode = 1;
