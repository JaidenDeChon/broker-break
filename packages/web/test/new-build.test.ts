import { describe, expect, test } from "bun:test";
import { entryScript } from "../src/lib/new-build";

describe("entryScript", () => {
  test("finds the built page's entry script", () => {
    const html = `<!doctype html><html><head>
    <script type="module" crossorigin src="/assets/main-Czd1kwMr.js"></script>
    <link rel="modulepreload" crossorigin href="/assets/redact-editor-B1ffFDhF.js">
  </head><body><div id="root"></div></body></html>`;
    expect(entryScript(html)).toBe("/assets/main-Czd1kwMr.js");
  });

  test("is null for a page without one (an error page while the app restarts)", () => {
    expect(entryScript("<html><body>Bad gateway</body></html>")).toBeNull();
    expect(entryScript("")).toBeNull();
  });
});
