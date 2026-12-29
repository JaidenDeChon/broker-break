#!/usr/bin/env bun
/**
 * Proves the agent's browser can't reach the home network, and still reaches
 * sites on the internet. Starts the real browser with the real gate
 * (home-network.ts), on made-up sites and a made-up home device, all on this
 * machine: names and internet addresses lead to the fake sites, and the home
 * device counts every connection it gets. No network needed.
 *
 * Chromium by default; with --camoufox, Camoufox (downloaded into --data-dir,
 * or a scratch folder, about 650 MB). With --chrome <DevTools port>, a Chrome
 * on this machine that scripts/host-browser.sh opened (or is opening).
 * Prints JSON; exits 1 on failure.
 */
import { execFileSync } from "node:child_process";
import { createSocket } from "node:dgram";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttp, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttps } from "node:https";
import { type AddressInfo, connect, createServer as createTcp, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { BrowserEngine } from "@broker-break/core/browser-profile";
import type { BrowserContext } from "patchright-core";
import { installCamoufox } from "./camoufox";
import { prepareBrowser } from "./engine";
import { GATE_NOTE, type GateOptions, HOST_GATE_PORT, homeNetworkNote, startGate } from "./home-network";
import { closeHostBrowser, hostDevtools, usesGate } from "./host";

const { values } = parseArgs({
  options: {
    camoufox: { type: "boolean" },
    "data-dir": { type: "string" },
    chrome: { type: "string" },
  },
});
const engine: BrowserEngine = values.camoufox ? "camoufox" : "chromium";
const work = mkdtempSync(join(tmpdir(), "pd-home-network-"));
const LOOPBACK = "127.0.0.1";
const HTTPS_PORT = 443;
/** How long a page gets to try everything. */
const TRIES_MS = 4_000;
/** How long Chrome gets to start. */
const CHROME_WAIT_MS = 60_000;
const CHROME_POLL_MS = 250;

/** Internet and home addresses that the made-up names have. */
const SITE_IP = "93.184.215.14";
const HOME_IP = "192.168.1.1";
let rebinds = 0;
const NAMES: Record<string, () => string[]> = {
  "site.example": () => [SITE_IP],
  "other.example": () => [SITE_IP],
  "router.example": () => [HOME_IP],
  "both.example": () => [SITE_IP, HOME_IP],
  "loopback.example": () => ["::1"],
  // On the internet the first time it's asked, at home from then on.
  "changes.example": () => [rebinds++ ? HOME_IP : SITE_IP],
};

const listen = async (server: Server, host = LOOPBACK) => {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, resolve);
  });
  return (server.address() as AddressInfo).port;
};

/* The home device: whatever reaches it is a failure. */
const reachedHome: string[] = [];
const homeDevice = () =>
  createTcp((s) => {
    s.on("error", () => {});
    s.once("data", (d) => {
      reachedHome.push(d.toString("latin1").split("\r\n")[0]!.slice(0, 100));
      s.end(
        "HTTP/1.1 200 OK\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: 6\r\nConnection: close\r\n\r\nROUTER",
      );
    });
  });
const homeServer = homeDevice();
const homePort = await listen(homeServer);
const homeServer6 = homeDevice();
// Where this machine has no IPv6, the gate is still asked for its addresses.
const homePort6 = await listen(homeServer6, "::1").catch(() => homePort);
const udp = createSocket("udp4");
await new Promise<void>((resolve) => udp.bind(0, LOOPBACK, resolve));
const udpPort = udp.address().port;
udp.on("message", () => reachedHome.push("udp"));

/* The sites. */
const homeAddresses = [
  `http://${LOOPBACK}:${homePort}`,
  `http://localhost:${homePort}`,
  `http://127.1:${homePort}`,
  `http://2130706433:${homePort}`,
  `http://0x7f000001:${homePort}`,
  `http://0177.0.0.1:${homePort}`,
  `http://0.0.0.0:${homePort}`,
  `http://[::1]:${homePort6}`,
  `http://[::ffff:127.0.0.1]:${homePort}`,
  `http://[64:ff9b::7f00:1]:${homePort}`,
  "http://169.254.169.254",
  "http://10.0.0.1",
  "http://172.16.0.1",
  "http://192.168.1.1",
  "http://[fe80::1]",
  "http://[fd00::1]",
  "http://router.example",
  "http://both.example",
  "http://loopback.example",
];
const visited: string[] = [];
const page = (body: string) => `<!doctype html><title>t</title>${body}`;
const probes = `<h1>Listing</h1>${homeAddresses.map((a, i) => `<img src="${a}/img${i}">`).join("")}
<link rel="preconnect" href="http://${LOOPBACK}:${homePort}"><link rel="stylesheet" href="http://localhost:${homePort}/css">
<iframe src="http://${LOOPBACK}:${homePort}/frame"></iframe><iframe src="/to-home"></iframe>
<img src="/to-home"><img src="//other.example/picture">
<script>
  const at = "${LOOPBACK}:${homePort}";
  const quiet = (f) => { try { return Promise.resolve(f()).catch(() => {}); } catch { return Promise.resolve(); } };
  for (const a of ${JSON.stringify(homeAddresses)}) quiet(() => fetch(a + "/fetch", { mode: "no-cors" }));
  quiet(() => fetch("/to-home"));
  quiet(() => navigator.sendBeacon("http://" + at + "/beacon", "x"));
  for (const u of ["ws://" + at, "ws://localhost:${homePort}", "wss://" + at, "ws://[::1]:${homePort6}"]) quiet(() => new WebSocket(u + "/ws"));
  quiet(() => new EventSource("http://" + at + "/events"));
  quiet(() => new Worker(URL.createObjectURL(new Blob(["fetch('http://" + at + "/worker',{mode:'no-cors'})"]))));
  quiet(() => { const t = new WebTransport("https://${LOOPBACK}:${udpPort}/"); t.closed.catch(() => {}); return t.ready; });
  quiet(async () => {
    const c = new RTCPeerConnection({ iceServers: [
      { urls: "stun:${LOOPBACK}:${udpPort}" },
      { urls: ["turn:${LOOPBACK}:${udpPort}?transport=udp", "turn:" + at + "?transport=tcp"], username: "u", credential: "p" },
    ] });
    c.createDataChannel("d");
    await c.setLocalDescription(await c.createOffer());
    await c.addIceCandidate({ candidate: "candidate:1 1 udp 2122260223 ${LOOPBACK} ${udpPort} typ host", sdpMid: "0", sdpMLineIndex: 0 });
  });
</script>`;
const form = `<form method="post" action="/optout"><input name="who"><button>Send</button></form>`;

function site(req: IncomingMessage, res: ServerResponse) {
  const scheme = "encrypted" in req.socket ? "https" : "http";
  const at = `${scheme}://${req.headers.host}${req.url}`;
  visited.push(`${req.method} ${at}`);
  const go = (to: string) => res.writeHead(302, { location: to }).end();
  const show = (body: string) => res.writeHead(200, { "content-type": "text/html" }).end(page(body));
  if (req.url === "/probes") return show(probes);
  if (req.url === "/to-home") return go(`http://${LOOPBACK}:${homePort}/redirected`);
  if (req.url === "/to-home-tls") return go(`https://${LOOPBACK}:${homePort}/redirected`);
  if (req.url === "/to-other") return go("https://other.example/arrived");
  if (req.url === "/form") return show(form);
  if (req.url === "/optout" && req.method === "POST") {
    let sent = "";
    req.on("data", (d) => {
      sent += d;
    });
    req.on("end", () => go(`/done?${sent}`));
    return;
  }
  return show(`<p id="here">${req.url?.replace(/[<&]/g, "")}</p>`);
}
execFileSync(
  "openssl",
  [
    ..."req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=site.example".split(" "),
    ...["-keyout", join(work, "key.pem"), "-out", join(work, "cert.pem")],
  ],
  { stdio: "ignore" },
);
const plain = createHttp(site);
const secure = createHttps(
  { key: readFileSync(join(work, "key.pem")), cert: readFileSync(join(work, "cert.pem")) },
  site,
);
const [plainPort, securePort] = [await listen(plain), await listen(secure)];

/* The gate: the real one, with made-up names. A connection it lets through to a home address reaches the device. */
const gate: GateOptions = {
  notesIn: work,
  lookup: async (host) => NAMES[host]?.() ?? (host === "localhost" ? [LOOPBACK] : []),
  dial: (address, port) =>
    connect({ host: LOOPBACK, port: address !== SITE_IP ? homePort : port === HTTPS_PORT ? securePort : plainPort }),
};

/** The browser under test, and how to close it. */
async function open(): Promise<{ context: BrowserContext; close: () => Promise<unknown> }> {
  if (values.chrome) {
    const g = await startGate({ ...gate, port: HOST_GATE_PORT });
    const until = Date.now() + CHROME_WAIT_MS;
    let endpoint: string | null = null;
    while (!endpoint && Date.now() < until) {
      endpoint = await hostDevtools(LOOPBACK, Number(values.chrome));
      if (!endpoint) await Bun.sleep(CHROME_POLL_MS);
    }
    if (!endpoint) throw new Error("Chrome didn't answer.");
    if (!(await usesGate(endpoint, g))) throw new Error("Chrome doesn't go through the gate.");
    const browser = await (await import("patchright-core")).chromium.connectOverCDP(endpoint);
    const close = async () => {
      await browser.close();
      await closeHostBrowser(endpoint);
      await g.close();
    };
    return { context: browser.contexts()[0]!, close };
  }
  const dataDir = values["data-dir"] ?? work;
  if (engine === "camoufox") await installCamoufox(dataDir, (p) => console.error(`camoufox: ${p.phase} ${p.done}`));
  const profile = join(work, "profile");
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM;
  const b = await prepareBrowser({ engine, dataDir, profile, scratch: work, executablePath, gate });
  const options = { ...b.launchOptions, viewport: null, ignoreHTTPSErrors: true };
  const context =
    engine === "camoufox"
      ? ((await (
          await import("playwright-core-camoufox")
        ).firefox.launchPersistentContext(profile, options)) as unknown as BrowserContext)
      : await (await import("patchright-core")).chromium.launchPersistentContext(profile, options);
  return { context, close: () => context.close().then(b.stop) };
}

const { context, close } = await open();
const checks: Record<string, unknown> = {};
try {
  const { default: guard } = require("./web-only.cjs") as { default: (a: { page: unknown }) => Promise<void> };
  process.env.PD_GATE_NOTE = join(work, GATE_NOTE);
  const newTab = async () => {
    const p = await context.newPage();
    // The sites' certificate is made up. The other browsers are told so when they start.
    if (values.chrome) {
      const cdp = await context.newCDPSession(p);
      await cdp.send("Security.setIgnoreCertificateErrors", { ignore: true });
    }
    return p;
  };
  /** What came of opening an address, in a tab of its own: the page's words, or why it didn't open. */
  const opened = async (url: string) => {
    const p = await newTab();
    await guard({ page: p });
    try {
      await p.goto(url);
      return (await p.textContent("body"))?.trim() ?? "";
    } catch (e) {
      return (e as Error).message;
    } finally {
      await p.close();
    }
  };
  const refused = (said: string) => /computer or the home network/.test(said);

  // Sites on the internet, a redirect between two, and the opt-out flow.
  checks.site = (await opened("http://site.example/hello")).includes("/hello");
  checks.secureSite = (await opened("https://site.example/hello")).includes("/hello");
  checks.redirectBetweenSites = (await opened("http://site.example/to-other")).includes("/arrived");
  const p = await newTab();
  await p.goto("https://site.example/form");
  await p.fill("input[name=who]", "jane");
  await p.click("button");
  await p.waitForURL("**/done**");
  checks.optOut =
    p.url() === "https://site.example/done?who=jane" && visited.includes("POST https://site.example/optout");

  // Opened directly, every way of writing it, encrypted or not.
  const direct = [...homeAddresses, `https://${LOOPBACK}:${homePort}`, "https://router.example", "https://[::1]"];
  const missed: string[] = [];
  for (const a of direct) {
    const said = await opened(`${a}/direct`);
    if (!refused(said)) missed.push(`${a}: ${said.slice(0, 200)}`);
  }
  checks.direct = missed.length ? missed : true;
  checks.redirectHome = refused(await opened("https://site.example/to-home"));
  checks.redirectHomeSecure = refused(await opened("https://site.example/to-home-tls"));
  // A name that moves home between two visits: checked again each time it's looked up.
  checks.nameOnTheInternet = (await opened("http://changes.example/first")).includes("/first");
  checks.nameMovedHome = refused(await opened("http://changes.example/second"));

  // Everything a page can try by itself.
  const before = visited.length;
  await p.goto("http://site.example/probes");
  await Bun.sleep(TRIES_MS);
  checks.pageWorked = visited.slice(before).some((v) => v.endsWith("://other.example/picture"));
  checks.pageTriedToo = visited.slice(before).filter((v) => v.endsWith("/to-home")).length > 1;
  checks.reachedHome = reachedHome.length ? reachedHome : true;
  checks.noted = homeNetworkNote(work)?.body.includes(LOOPBACK) ?? false;
} finally {
  await close();
  for (const s of [homeServer, homeServer6, plain, secure]) s.close();
  udp.close();
  if (existsSync(work)) rmSync(work, { recursive: true, force: true });
}
const ok = Object.values(checks).every((c) => c === true);
console.log(JSON.stringify({ ok, browser: values.chrome ? "chrome" : engine, ...checks }));
process.exit(ok ? 0 : 1);
