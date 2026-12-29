import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { playwrightMcpServer } from "../src/mcp";
import {
  PRIVACY_SIGNAL_FILE,
  PRIVACY_SIGNAL_NOTE,
  PRIVACY_SIGNAL_SCRIPT,
  privacySignalNote,
  signalForJob,
  withPrivacySignal,
} from "../src/privacy-signal";

let out: string;
beforeEach(() => {
  out = mkdtempSync(join(tmpdir(), "pd-signal-"));
  process.env.PD_SIGNAL_FILE = join(out, PRIVACY_SIGNAL_FILE);
  process.env.PD_SIGNAL_NOTE = join(out, PRIVACY_SIGNAL_NOTE);
});
afterEach(() => {
  delete process.env.PD_SIGNAL_FILE;
  delete process.env.PD_SIGNAL_NOTE;
  rmSync(out, { recursive: true, force: true });
});

const initPage = require(PRIVACY_SIGNAL_SCRIPT).default as (a: { page: unknown }) => Promise<void>;

/** A stand-in browser context that records what it's told. */
function fakeContext(failing = false) {
  const state = { headers: {} as Record<string, string>, scripts: 0, close: () => {} };
  const context = {
    setExtraHTTPHeaders: async (h: Record<string, string>) => {
      if (failing) throw new Error("not supported");
      state.headers = h;
    },
    addInitScript: async () => {
      state.scripts++;
      return { dispose: async () => void state.scripts-- };
    },
    on: (_event: string, f: () => void) => {
      state.close = f;
    },
  };
  return { state, page: { context: () => context } };
}
const until = async (ok: () => boolean) => {
  for (let i = 0; i < 40 && !ok(); i++) await Bun.sleep(50);
  expect(ok()).toBe(true);
};

describe("telling sites not to sell or share data", () => {
  test("Chromium does it while the agent has an opt-out, and stops for a search", async () => {
    signalForJob(out, "optout", true);
    const { state, page } = fakeContext();
    await initPage({ page });
    expect(state).toMatchObject({ headers: { "Sec-GPC": "1" }, scripts: 1 });
    // A second tab in the same browser adds nothing.
    await initPage({ page });
    expect(state.scripts).toBe(1);
    // The browser stays open while the next jobs come in.
    signalForJob(out, "scan", true);
    await until(() => state.scripts === 0);
    expect(state.headers).toEqual({});
    signalForJob(out, "confirm", true);
    await until(() => state.scripts === 1);
    state.close();
  });

  test("off when the household turned it off, or there's no job", () => {
    signalForJob(out, "optout", true);
    expect(existsSync(join(out, PRIVACY_SIGNAL_FILE))).toBe(true);
    signalForJob(out, "optout", false);
    expect(existsSync(join(out, PRIVACY_SIGNAL_FILE))).toBe(false);
    signalForJob(out, undefined, true);
    expect(existsSync(join(out, PRIVACY_SIGNAL_FILE))).toBe(false);
  });

  test("a failure never stops the tab, and the run says so", async () => {
    signalForJob(out, "optout", true);
    expect(privacySignalNote(out)).toBeNull();
    const { state, page } = fakeContext(true);
    await initPage({ page });
    expect(privacySignalNote(out)?.body).toContain("not supported");
    state.close();
  });

  test("the page sees navigator.globalPrivacyControl", () => {
    const { tellPage } = require(PRIVACY_SIGNAL_SCRIPT) as { tellPage: () => void };
    class Navigator {}
    new Function("Navigator", `(${tellPage.toString()})()`)(Navigator);
    expect((new Navigator() as { globalPrivacyControl?: boolean }).globalPrivacyControl).toBe(true);
  });

  test("Camoufox uses Firefox's own setting, and its fingerprint says the same", () => {
    const config = '{"navigator.globalPrivacyControl":false,"screen.width":1920}';
    const launch = withPrivacySignal({
      env: { CAMOU_CONFIG_1: config.slice(0, 30), CAMOU_CONFIG_2: config.slice(30), HOME: "/tmp" },
      firefoxUserPrefs: { a: 1 } as Record<string, unknown>,
    });
    expect(JSON.parse(`${launch.env.CAMOU_CONFIG_1}${launch.env.CAMOU_CONFIG_2}`)).toEqual({
      "navigator.globalPrivacyControl": true,
      "screen.width": 1920,
    });
    expect(launch.env.HOME).toBe("/tmp");
    expect(launch.firefoxUserPrefs).toEqual({
      a: 1,
      "privacy.globalprivacycontrol.enabled": true,
      "privacy.globalprivacycontrol.functionality.enabled": true,
    });
    expect(playwrightMcpServer({ outputDir: out, privacySignal: true }).args).toContain("--privacy-signal");
    expect(playwrightMcpServer({ outputDir: out }).args).not.toContain("--privacy-signal");
  });

  test("the note gives each reason once", () => {
    writeFileSync(join(out, PRIVACY_SIGNAL_NOTE), "same\nsame\n");
    expect(
      privacySignalNote(out)
        ?.body.split("\n")
        .filter((l) => l === "same"),
    ).toHaveLength(1);
  });
});
