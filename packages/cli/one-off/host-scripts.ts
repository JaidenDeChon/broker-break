#!/usr/bin/env bun
import { Database } from "bun:sqlite";
/**
 * One-off, not for main: tries the helper and its Chrome script on a real Mac
 * or Windows machine. The app runs here instead of in Docker, on an empty
 * database, and the helper that's already running takes its jobs. Everything
 * the pages ask for is on this machine or example.com and wikipedia.org.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { homedir, hostname, networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { closeHostBrowser, hostDevtools } from "@broker-break/browser";
import {
  dropHostBrowser,
  helperStatus,
  initialize,
  openContext,
  requestHostBrowser,
  setHostBrowser,
} from "@broker-break/core";
import { createApp } from "@broker-break/server";
import { chromium } from "patchright-core";
import { openHostBrowser } from "../src/host-browser";

const LOOPBACK = "127.0.0.1";
const DASHBOARD_PORT = 4321;
const CHROME_PORT = 23_456;
const MINUTES = 5;
const WAIT_MS = 90_000;
const POLL_MS = 500;
const SETTLE_MS = 3_000;
const repo = join(import.meta.dir, "..", "..", "..");
/** The stand-in for docker answers only while this file exists. */
const published = process.env.GATE_PUBLISHED!;
const windows = process.platform === "win32";
const profile = process.env.TRY_PROFILE
  ? process.env.TRY_PROFILE
  : windows
    ? join(process.env.LOCALAPPDATA!, "Broker Break", "Host browser")
    : join(homedir(), "Library", "Application Support", "Broker Break", "Host browser");
const chrome = process.env.CHROME_PATH!;

const results: Record<string, unknown> = {};
const say = (name: string, value: unknown) => {
  results[name] = value;
  console.log(`${value === true ? "ok  " : "    "} ${name}: ${JSON.stringify(value)}`);
};

/* The app, with the token the helper reads. */
const work = mkdtempSync(join(tmpdir(), "pd-host-scripts-"));
const token = crypto.randomUUID();
mkdirSync(join(repo, "secrets"), { recursive: true });
writeFileSync(join(repo, "secrets", "helper_token"), token);
process.env.PD_BROKERS_DIR = join(work, "brokers");
mkdirSync(process.env.PD_BROKERS_DIR);
const paths = { dataDir: join(work, "data"), keyFile: join(work, "vault.key") };
await initialize(paths, { actor: "test" });
const ctx = await openContext(paths, "dashboard");
const app = createApp(ctx, { helperTokenHash: createHash("sha256").update(token).digest("hex") });
const server = Bun.serve({ port: DASHBOARD_PORT, hostname: LOOPBACK, fetch: app.fetch });

/* The stand-in home device, on every address of this machine. */
const deviceLog: string[] = [];
const device = createServer((s) => {
  s.on("error", () => {});
  s.once("data", (d) => {
    deviceLog.push(d.toString("latin1").split("\r\n")[0]!);
    s.end("HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: close\r\n\r\nDEVICE");
  });
});
await new Promise<void>((resolve) => device.listen(0, "0.0.0.0", resolve));
const devicePort = (device.address() as AddressInfo).port;
const own = Object.values(networkInterfaces())
  .flat()
  .filter((a) => a && a.family === "IPv4" && !a.internal)
  .map((a) => a!.address);
const deviceAddresses = [LOOPBACK, "localhost", ...own, hostname()].map((h) => `http://${h}:${devicePort}/`);

const until = async (what: () => unknown | Promise<unknown>, ms = WAIT_MS) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(POLL_MS)) if (await what()) return true;
  return false;
};
const job = () => helperStatus(ctx).job;
const jobOver = () => until(() => job()?.state === "done" || job()?.state === "failed");
const answers = () => hostDevtools(LOOPBACK, CHROME_PORT);

/** Opens an address in a tab of its own: its title and text, or why not. */
async function open(endpoint: string, url: string) {
  const browser = await chromium.connectOverCDP(endpoint);
  const page = await browser.contexts()[0]!.newPage();
  try {
    await page.goto(url, { timeout: 20_000 });
    return `${await page.title()} | ${(await page.textContent("body"))?.trim().slice(0, 80)}`;
  } catch (e) {
    return `not opened: ${(e as Error).message.split("\n")[0]}`;
  } finally {
    await page.close().catch(() => {});
    await browser.close();
  }
}
/** Gives Chrome a cookie to keep, as a site would. */
async function giveCookie(endpoint: string, name: string) {
  const browser = await chromium.connectOverCDP(endpoint);
  const expires = Math.floor(Date.now() / 1000) + 86_400;
  await browser.contexts()[0]!.addCookies([{ name, value: "1", domain: "example.com", path: "/", expires }]);
  await browser.close();
}
/** Whether a cookie is saved in the helper's profile. */
const cookieSaved = (name: string) => {
  const file = [join(profile, "Default", "Network", "Cookies"), join(profile, "Default", "Cookies")].find(existsSync);
  if (!file) return "no cookies file";
  const copy = join(work, `cookies-${name}`);
  copyFileSync(file, copy);
  const db = new Database(copy);
  const found = db.query("select name from cookies").all() as { name: string }[];
  db.close();
  return found.some((c) => c.name === name) || found.map((c) => c.name);
};
/** Chrome processes on the helper's profile. */
const chromes = () => {
  const cmd = windows
    ? [
        "powershell",
        "-NoProfile",
        "-Command",
        "Get-CimInstance Win32_Process -Filter \"Name = 'chrome.exe'\" | ForEach-Object CommandLine",
      ]
    : ["ps", "-axo", "command"];
  return Bun.spawnSync(cmd)
    .stdout.toString()
    .split("\n")
    .filter((l) => l.includes("--user-data-dir=") && l.includes("Host browser")).length;
};
const leftInProfile = () => {
  const keep = new Set(["Cookies", "Cookies-journal", "Network", "Local Storage", "Preferences", "Secure Preferences"]);
  const top = readdirSync(profile).filter((f) => !["Local State", "Default"].includes(f));
  const inner = readdirSync(join(profile, "Default")).filter((f) => !keep.has(f));
  return [...top, ...inner];
};
const cleaned = async (name: string) => {
  await jobOver();
  say(`${name}: the job ended`, job()?.state);
  console.log(`---- what the app shows for the job\n${job()?.log}\n----`);
  say(`${name}: Chrome is gone`, chromes() === 0 || chromes());
  const left = leftInProfile();
  say(`${name}: only cookies, site storage and settings are kept`, left.length === 0 || left);
};

try {
  say("the helper checked in", await until(() => helperStatus(ctx).connected));
  console.log(JSON.stringify(helperStatus(ctx)));
  setHostBrowser(ctx, true);

  console.log("\n== The app's own way: a run opens Chrome through the helper");
  writeFileSync(published, "");
  const notes: string[] = [];
  const log = { note: (...n: (string | undefined)[]) => void notes.push(n.filter(Boolean).join(": ")) };
  const host = await openHostBrowser(ctx, { minutes: MINUTES, log }, { address: async () => LOOPBACK });
  say("Chrome opened and goes through the app", Boolean(host) || notes);
  if (host) {
    host.noteIn(work);
    await giveCookie(host.endpoint, "closed_by_run");
    for (const url of ["https://example.com/", "http://example.com/", "https://www.wikipedia.org/"]) {
      const said = await open(host.endpoint, url);
      say(`opens ${url}`, /Example Domain|Wikipedia/.test(said) || said);
    }
    for (const url of deviceAddresses) console.log(`     ${url} -> ${await open(host.endpoint, url)}`);
    await Bun.sleep(SETTLE_MS);
    say("the stand-in device's log is empty", deviceLog.length === 0 || deviceLog);
    await host.close();
    await cleaned("closed by the run");
    say("closed by the run: its cookies are saved", cookieSaved("closed_by_run"));
  }
  console.log(notes.join("\n"));

  console.log("\n== The full list of tries, with made-up sites, in a Chrome the helper opens");
  const asked = requestHostBrowser(ctx, { port: CHROME_PORT, minutes: MINUTES });
  if (typeof asked === "string") say("the list ran", asked);
  else {
    const script = join(repo, "packages", "browser", "src", "home-network-smoke.ts");
    const run = spawn(process.execPath, [script, "--chrome", String(CHROME_PORT)], { stdio: "inherit" });
    say("the list passed", await new Promise((r) => run.on("exit", (code) => r(code === 0 || code))));
    await cleaned("closed over DevTools");
  }

  console.log("\n== The app gives up on a run: the helper closes Chrome");
  const dropped = requestHostBrowser(ctx, { port: CHROME_PORT, minutes: MINUTES });
  if (typeof dropped === "string") say("it opened", dropped);
  else {
    say("it opened", await until(answers));
    await giveCookie((await answers())!, "closed_by_helper");
    dropHostBrowser(ctx, dropped.id, "The run ended, so Chrome was closed.");
    say("the helper closed it", await until(async () => chromes() === 0));
    await until(() => leftInProfile().length === 0, SETTLE_MS * 10);
    const left = leftInProfile();
    say("dropped: only cookies, site storage and settings are kept", left.length === 0 || left);
    say("dropped: its cookies are saved", cookieSaved("closed_by_helper"));
  }

  if (!windows) {
    console.log("\n== A lock left by a Chrome from before this computer changed its name");
    const lock = join(profile, "SingletonLock");
    rmSync(lock, { force: true });
    symlinkSync("another-name-1", lock);
    await Bun.sleep(SETTLE_MS * 4);
    const again = requestHostBrowser(ctx, { port: CHROME_PORT, minutes: MINUTES });
    if (typeof again === "string") say("it opened over the lock", again);
    else {
      say("it opened over the lock", await until(answers, 60_000));
      const at = await answers();
      if (at) await closeHostBrowser(at);
      else dropHostBrowser(ctx, again.id, "Chrome didn't answer.");
      await until(() => chromes() === 0);
      await Bun.sleep(SETTLE_MS * 4);
    }
  }

  console.log("\n== The app's way out isn't there: Chrome stays closed, and the app says why");
  rmSync(published);
  // The helper only takes the next job once it has reported the last one.
  await Bun.sleep(SETTLE_MS * 4);
  const said: string[] = [];
  const none = await openHostBrowser(
    ctx,
    { minutes: MINUTES, log: { note: (...n: (string | undefined)[]) => void said.push(n.filter(Boolean).join(": ")) } },
    { address: async () => LOOPBACK },
  );
  say("Chrome wasn't opened", none === null && chromes() === 0);
  say("the run's log says why", said.some((s) => s.includes("keeps Chrome off your home network")) || said);
  say("the job shows as failed", job()?.state === "failed" || job()?.state);
  console.log(`---- what the app shows for the job\n${job()?.log}\n----`);

  console.log("\n== For comparison: Chrome opened by hand, not by the helper");
  deviceLog.length = 0;
  const plain = join(work, "plain");
  const hand = spawn(
    chrome,
    [
      `--user-data-dir=${plain}`,
      `--remote-debugging-port=${CHROME_PORT}`,
      "--no-first-run",
      "--no-default-browser-check",
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  await until(answers);
  const endpoint = await answers();
  if (endpoint) {
    for (const url of deviceAddresses) console.log(`     ${url} -> ${await open(endpoint, url)}`);
    await closeHostBrowser(endpoint);
  }
  hand.kill();
  console.log(JSON.stringify(deviceLog));
  say("the stand-in device answers when nothing is in the way", deviceLog.length > 0);
} finally {
  server.stop(true);
  device.close();
  if (existsSync(join(work, "home-network.log"))) console.log(readFileSync(join(work, "home-network.log"), "utf8"));
}
const failed = Object.entries(results).filter(([k, v]) => v !== true && !k.endsWith("the job ended"));
console.log(failed.length ? `\nNOT OK: ${JSON.stringify(Object.fromEntries(failed), null, 2)}` : "\nALL OK");
process.exit(failed.length ? 1 : 0);
