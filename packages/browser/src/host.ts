import { lookup } from "node:dns/promises";
import { chromium } from "playwright";

/**
 * Chrome on the person's own computer (scripts/host-chrome.sh), for agents in
 * the container to browse with. Sites then see a real Mac or PC: its graphics
 * card, fonts, time zone and screen, instead of a Linux server with a
 * software GPU. The helper starts Chrome with its own profile (never the
 * person's everyday one) and the DevTools protocol on this port, on that
 * computer only; Docker Desktop passes host.docker.internal through to it.
 * While it's open, agent runs use it; otherwise they use the container's own.
 */
export const HOST_CHROME_PORT = Number(process.env.PD_HOST_CHROME_PORT) || 9339;
const HOST_NAMES = ["host.docker.internal", "127.0.0.1"];

export interface HostChrome {
  /** An IP address: Chrome refuses DevTools requests that name a host. */
  host: string;
  port: number;
  /** Like "Chrome/143.0.7499.40". */
  browser: string;
  /** The address Playwright connects to. */
  endpoint: string;
}

/** Chrome from the host helper, if it's open now; null if not. */
export async function findHostChrome(port = HOST_CHROME_PORT, timeoutMs = 1500): Promise<HostChrome | null> {
  for (const name of HOST_NAMES) {
    const host = await lookup(name, { family: 4 }).then(
      (r) => r.address,
      () => null,
    );
    if (!host) continue;
    try {
      const res = await fetch(`http://${host}:${port}/json/version`, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) continue;
      const v = (await res.json()) as { Browser?: string; webSocketDebuggerUrl?: string };
      if (!v.Browser || !v.webSocketDebuggerUrl) continue;
      return { host, port, browser: v.Browser, endpoint: `http://${host}:${port}` };
    } catch {}
  }
  return null;
}

/**
 * Opens a page in the host's Chrome for a person, then lets go of it, so the
 * site sees no automation while they pass its check. Returns the tab's target
 * id and how to close it.
 */
export async function openHostTab(chrome: HostChrome, url: string) {
  const browser = await chromium.connectOverCDP(chrome.endpoint, { timeout: 10_000 });
  let target: string;
  try {
    const context = browser.contexts()[0] ?? (await browser.newContext());
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    target = ((await cdp.send("Target.getTargetInfo")) as { targetInfo: { targetId: string } }).targetInfo.targetId;
    await cdp.detach();
    page.goto(url).catch(() => {});
    // Give the navigation a moment to start before letting go.
    await page.waitForURL((u) => u.href !== "about:blank", { timeout: 5000 }).catch(() => {});
  } finally {
    await browser.close().catch(() => {});
  }
  return {
    target,
    close: () =>
      fetch(`${chrome.endpoint}/json/close/${encodeURIComponent(target)}`).then(
        () => {},
        () => {},
      ),
  };
}
