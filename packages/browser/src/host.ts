import { lookup } from "node:dns/promises";
import type { Gate } from "./home-network";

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

/** One DevTools command to the browser itself. Resolves with its result, or null when it fails or doesn't answer. */
function tellBrowser(endpoint: string, method: string, params: object | undefined, timeoutMs: number) {
  return new Promise<Record<string, unknown> | null>((resolve) => {
    let ws: WebSocket | undefined;
    const done = (result: Record<string, unknown> | null) => {
      clearTimeout(timer);
      try {
        ws?.close();
      } catch {}
      resolve(result);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    try {
      ws = new WebSocket(endpoint);
    } catch {
      done(null);
      return;
    }
    ws.onopen = () => ws?.send(JSON.stringify({ id: 1, method, params }));
    ws.onmessage = (m) => {
      const answer = JSON.parse(String(m.data)) as { id?: number; result?: Record<string, unknown> };
      // Chrome also tells about other things meanwhile.
      if (answer.id === 1) done(answer.result ?? null);
    };
    ws.onclose = () => done(null);
    ws.onerror = () => done(null);
  });
}

const GATE_CHECK_MS = 10_000;
/** Ports the check asks for: ones no browser refuses to open by itself. */
const CHECK_PORTS = { from: 30_000, count: 10_000 };

/**
 * Whether Chrome on the computer goes through the gate, even for the
 * computer's own addresses, which Chrome keeps from a proxy unless told
 * otherwise. Asked in a tab of its own that's closed again, before the run
 * gets the browser.
 */
export async function usesGate(endpoint: string, gate: Pick<Gate, "askedForLoopback">, timeoutMs = GATE_CHECK_MS) {
  const port = CHECK_PORTS.from + Math.floor(Math.random() * CHECK_PORTS.count);
  const asked = gate.askedForLoopback(port, timeoutMs);
  const tab = await tellBrowser(endpoint, "Target.createTarget", { url: `http://127.0.0.1:${port}/` }, timeoutMs);
  const did = await asked;
  if (tab) await tellBrowser(endpoint, "Target.closeTarget", tab, timeoutMs);
  return did;
}

/**
 * Asks Chrome on the computer to quit, which ends the helper's job there.
 * Done when Chrome answers or hangs up, or after a few seconds; a Chrome
 * that's already gone is fine.
 */
export async function closeHostBrowser(endpoint: string, timeoutMs = 5_000): Promise<void> {
  await tellBrowser(endpoint, "Browser.close", undefined, timeoutMs);
}
