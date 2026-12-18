import { lookup } from "node:dns/promises";

/**
 * Chrome on the person's own computer, which the helper opens for a run when
 * "Use Chrome on my computer" is on (docs/bot-blocking-plan.md, option 6).
 * The container reaches that computer as host.docker.internal: Docker
 * Desktop on a Mac or Windows PC forwards it to the computer's own loopback,
 * where Chrome listens. Chrome answers DevTools requests only when they're
 * addressed to an IP address or "localhost" (so web pages can't), so the
 * name is turned into its address here first.
 */
export const HOST_NAME = "host.docker.internal";

/** The computer's address as the container sees it, ready to go in a URL. */
export async function hostAddress(name = HOST_NAME): Promise<string> {
  const { address, family } = await lookup(name);
  return family === 6 ? `[${address}]` : address;
}

/**
 * Chrome's DevTools address on the computer, or null while it isn't
 * answering. Chrome names itself by the address it was asked at, so only
 * its browser path is taken from the answer.
 */
export async function hostDevtools(address: string, port: number, fetchImpl: typeof fetch = fetch) {
  try {
    const res = await fetchImpl(`http://${address}:${port}/json/version`, { signal: AbortSignal.timeout(2_000) });
    if (!res.ok) return null;
    const { webSocketDebuggerUrl } = (await res.json()) as { webSocketDebuggerUrl?: unknown };
    if (typeof webSocketDebuggerUrl !== "string") return null;
    const { pathname } = new URL(webSocketDebuggerUrl);
    if (!/^\/devtools\/browser\/[\w-]+$/.test(pathname)) return null;
    return `ws://${address}:${port}${pathname}`;
  } catch {
    return null;
  }
}

/**
 * Asks Chrome on the computer to quit, which ends the helper's job there.
 * Done when Chrome answers or hangs up, or after a few seconds; a Chrome
 * that's already gone is fine.
 */
export function closeHostBrowser(endpoint: string, timeoutMs = 5_000): Promise<void> {
  return new Promise((resolve) => {
    let ws: WebSocket | undefined;
    const done = () => {
      clearTimeout(timer);
      try {
        ws?.close();
      } catch {}
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    try {
      ws = new WebSocket(endpoint);
    } catch {
      done();
      return;
    }
    ws.onopen = () => ws?.send(JSON.stringify({ id: 1, method: "Browser.close" }));
    ws.onmessage = done;
    ws.onclose = done;
    ws.onerror = done;
  });
}
