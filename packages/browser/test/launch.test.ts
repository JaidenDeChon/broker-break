import { describe, expect, test } from "bun:test";
import { browserLaunch, playwrightMcpServer } from "../src/mcp";

const base = { cacheDir: "/tmp/cache", xvfb: "/usr/bin/Xvfb" };

describe("how the agent's Chromium starts", () => {
  test("headed on a virtual screen on Linux without one, never announcing automation", () => {
    const l = browserLaunch({ ...base, platform: "linux", display: false });
    expect(l.virtualScreen).toBe(true);
    expect(l.launchOptions.headless).toBe(false);
    expect(l.launchOptions.ignoreDefaultArgs).toContain("--enable-automation");
    expect(l.launchOptions.args).toContain("--disable-blink-features=AutomationControlled");
    expect(l.launchOptions.args).toContain("--disk-cache-dir=/tmp/cache");
  });

  test("uses a real screen when there is one, and headless only as a last resort", () => {
    const headed = { virtualScreen: false, launchOptions: { headless: false } };
    expect(browserLaunch({ ...base, platform: "darwin", display: false })).toMatchObject(headed);
    expect(browserLaunch({ ...base, platform: "linux", display: true })).toMatchObject(headed);
    expect(browserLaunch({ ...base, platform: "linux", display: false, xvfb: null }).launchOptions.headless).toBe(true);
  });

  test("the server keeps the profile it's given, in an empty environment", () => {
    const s = playwrightMcpServer({ outputDir: "/tmp/out", profileDir: "/data/browser-profile" });
    expect(s.command).toBe("env");
    expect(s.args[0]).toBe("-i");
    expect(s.args.join(" ")).toContain("--profile /data/browser-profile");
    expect(s.args.join(" ")).not.toContain("--isolated");
  });
});
