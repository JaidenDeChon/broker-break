#!/usr/bin/env bun
/**
 * Proves the agent's browser works in this environment: launch Chromium,
 * fill and submit a form, take a screenshot. Prints JSON; exits 1 on failure.
 * No network needed: the page is local.
 */
import { launchBrowser } from "./index";

const started = performance.now();
const browser = await launchBrowser();
try {
  const page = await browser.newPage();
  await page.setContent(`
    <form><input name="q"><button type="submit">Search</button></form><p id="out"></p>
    <script>
      document.querySelector("form").onsubmit = (e) => {
        e.preventDefault();
        document.querySelector("#out").textContent = "searched " + document.querySelector("input").value;
      };
    </script>`);
  await page.fill("input[name=q]", "Jane Doe");
  await page.click("button");
  const result = await page.textContent("#out");
  const screenshot = await page.screenshot({ fullPage: true });
  const ok = result === "searched Jane Doe" && screenshot.length > 1000;
  console.log(
    JSON.stringify({
      ok,
      runtime: `bun ${Bun.version}`,
      browser: browser.version(),
      screenshotBytes: screenshot.length,
      ms: Math.round(performance.now() - started),
    }),
  );
  if (!ok) process.exitCode = 1;
} finally {
  await browser.close();
}
