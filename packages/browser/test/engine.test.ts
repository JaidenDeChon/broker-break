import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..", "..", "..", "node_modules");
const chromium = (pkg: string) =>
  (
    JSON.parse(readFileSync(join(root, pkg, "browsers.json"), "utf8")) as {
      browsers: { name: string; revision: string }[];
    }
  ).browsers.find((b) => b.name === "chromium")?.revision;

describe("the agent's browser engine", () => {
  test("Patchright expects the Chromium the image installs with Playwright", () => {
    // The Dockerfile installs Chromium with `bunx playwright install`; Patchright drives it.
    const installer = JSON.parse(readFileSync(join(root, "playwright", "package.json"), "utf8")).version as string;
    const core = [join("playwright", "node_modules", "playwright-core"), "playwright-core"].find((p) => {
      try {
        return JSON.parse(readFileSync(join(root, p, "package.json"), "utf8")).version === installer;
      } catch {
        return false;
      }
    });
    expect(core).toBeDefined();
    expect(chromium("patchright-core")).toBe(chromium(core!));
  });
});
