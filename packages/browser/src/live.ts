import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { processAlive, thisProcess } from "@broker-break/core/browser-profile";
import { SCREEN } from "./mcp";

/**
 * The agent's browser, live in the dashboard. Each open browser listens for
 * the DevTools protocol on a port on this machine only, and registers itself
 * in the data folder. The dashboard streams its screen with a screencast and
 * sends the person's clicks and keys back. A web page can't reach the port:
 * Chromium refuses DevTools connections from pages unless told otherwise.
 */

export interface LiveBrowser {
  /** Stays the same for the browser's life; names its file. */
  id: string;
  /** "<pid> <start time>" of the process that owns the browser. */
  owner: string;
  /** Chrome on the person's computer (host.ts): its IP address. Otherwise it's on 127.0.0.1. */
  host?: string;
  port: number;
  /** The tab to show, when the browser has others (a person's tab in the host's Chrome). */
  target?: string;
  startedAt: string;
  /** run: an agent run's browser. person: one a person opened from the dashboard. */
  kind: "run" | "person";
  /** The agent run it belongs to, when one does. */
  run?: string;
  /** The site a person opened it for. */
  site?: string;
  /** The task a person opened it from. */
  task?: string;
}

const ID = /^[a-z0-9-]{1,40}$/;

/** Registers a browser; returns the function that removes it. */
export function registerLive(dir: string, b: Omit<LiveBrowser, "owner" | "startedAt">): () => void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${b.id}.json`);
  const entry: LiveBrowser = { ...b, owner: thisProcess(), startedAt: new Date().toISOString() };
  writeFileSync(file, JSON.stringify(entry), { mode: 0o600 });
  return () => rmSync(file, { force: true });
}

/** The browsers open now; files left by processes that are gone are removed. */
export function listLive(dir: string): LiveBrowser[] {
  if (!existsSync(dir)) return [];
  const out: LiveBrowser[] = [];
  for (const name of readdirSync(dir)) {
    const file = join(dir, name);
    try {
      const b = JSON.parse(readFileSync(file, "utf8")) as LiveBrowser;
      if (ID.test(b.id) && processAlive(b.owner)) out.push(b);
      else rmSync(file, { force: true });
    } catch {
      rmSync(file, { force: true });
    }
  }
  return out.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

export const findLive = (dir: string, id: string) => (ID.test(id) ? listLive(dir).find((b) => b.id === id) : undefined);

/** A free port on this machine for DevTools. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
}

/** Starts Xvfb on a free display and waits until it takes connections. */
export async function startVirtualScreen() {
  const x = Bun.spawn(
    ["Xvfb", "-displayfd", "1", "-nolisten", "tcp", "-screen", "0", `${SCREEN.width}x${SCREEN.height}x24`],
    { stdin: "ignore", stdout: "pipe", stderr: "ignore" },
  );
  const reader = x.stdout.getReader();
  let text = "";
  while (!text.includes("\n")) {
    const { value, done } = await reader.read();
    if (done) throw new Error("Xvfb didn't start.");
    text += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  return { stop: () => x.kill(), display: `:${text.trim()}` };
}

/* Watching and driving it ------------------------------------------------- */

export interface Frame {
  /** A JPEG, base64. */
  data: string;
  width: number;
  height: number;
}

/** What the person does in the pane. x and y are fractions of the picture, 0 to 1. */
export type LiveInput =
  | { type: "click"; x: number; y: number }
  | { type: "wheel"; x: number; y: number; deltaY: number }
  | { type: "text"; text: string }
  | { type: "key"; key: (typeof KEYS)[number] };

/** The keys the pane sends as keys; everything printable goes as text. */
export const KEYS = ["Enter", "Backspace", "Tab", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"] as const;
const KEY_CODES: Record<(typeof KEYS)[number], number> = {
  Enter: 13,
  Backspace: 8,
  Tab: 9,
  Escape: 27,
  ArrowUp: 38,
  ArrowDown: 40,
  ArrowLeft: 37,
  ArrowRight: 39,
};

/**
 * Connects to a live browser's page over DevTools: streams its screen to
 * `onFrame` and returns how to send input, and to stop. Watches `target`, or
 * else the first tab (Chrome lists the most recently used first). `onClose` fires when that tab or the browser closes.
 */
export async function watchLive(
  b: Pick<LiveBrowser, "host" | "port" | "target">,
  onFrame: (f: Frame) => void,
  onPage: (p: { url: string; title: string }) => void,
  onClose: () => void = () => {},
) {
  const address = `${b.host ?? "127.0.0.1"}:${b.port}`;
  const targets = (await (
    await fetch(`http://${address}/json/list`, { signal: AbortSignal.timeout(5000) })
  ).json()) as {
    id: string;
    type: string;
    url: string;
    title: string;
    webSocketDebuggerUrl?: string;
  }[];
  const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl && (!b.target || t.id === b.target));
  if (!page?.webSocketDebuggerUrl) throw new Error("The browser has no page open.");
  // Only ever the browser at the address it registered, whatever answered.
  const target = new URL(page.webSocketDebuggerUrl);
  if (target.protocol !== "ws:" || target.host !== address) {
    throw new Error("The browser answered with an unexpected address.");
  }
  onPage({ url: page.url, title: page.title });
  const ws = new WebSocket(target.href);
  let next = 1;
  let size = { width: SCREEN.width, height: SCREEN.height };
  const send = (method: string, params: Record<string, unknown> = {}) =>
    ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ id: next++, method, params }));
  await new Promise<void>((resolve, reject) => {
    const slow = setTimeout(() => {
      ws.close();
      reject(new Error("The browser didn't answer."));
    }, 5000);
    ws.onopen = () => {
      clearTimeout(slow);
      resolve();
    };
    ws.onerror = () => {
      clearTimeout(slow);
      reject(new Error("Couldn't connect to the browser."));
    };
  });
  // The tab or the browser closed (the agent's browser closes when idle and
  // reopens on its next step): the dashboard reconnects to whatever is open then.
  ws.onclose = () => onClose();
  const historyId = 1;
  ws.onmessage = (e) => {
    const m = JSON.parse(String(e.data));
    if (m.id === historyId && m.result?.entries) {
      const entry = m.result.entries[m.result.currentIndex];
      if (entry) onPage({ url: entry.url, title: entry.title });
    } else if (m.method === "Page.screencastFrame") {
      send("Page.screencastFrameAck", { sessionId: m.params.sessionId });
      size = { width: m.params.metadata.deviceWidth, height: m.params.metadata.deviceHeight };
      onFrame({ data: m.params.data, ...size });
    } else if (m.method === "Page.frameNavigated" && !m.params.frame.parentId) {
      onPage({ url: m.params.frame.url, title: "" });
    }
  };
  send("Page.getNavigationHistory"); // id 1: the address the list may not have caught up with
  send("Page.enable");
  send("Page.startScreencast", { format: "jpeg", quality: 70, maxWidth: 1280, maxHeight: 800, everyNthFrame: 1 });

  const at = (i: { x: number; y: number }) => ({
    x: Math.round(Math.min(Math.max(i.x, 0), 1) * size.width),
    y: Math.round(Math.min(Math.max(i.y, 0), 1) * size.height),
  });
  return {
    input(i: LiveInput) {
      if (i.type === "click") {
        for (const type of ["mousePressed", "mouseReleased"]) {
          send("Input.dispatchMouseEvent", { type, ...at(i), button: "left", clickCount: 1 });
        }
      } else if (i.type === "wheel") {
        send("Input.dispatchMouseEvent", { type: "mouseWheel", ...at(i), deltaX: 0, deltaY: i.deltaY });
      } else if (i.type === "text") {
        send("Input.insertText", { text: i.text });
      } else {
        const code = KEY_CODES[i.key];
        send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: i.key, windowsVirtualKeyCode: code });
        if (i.key === "Enter") send("Input.dispatchKeyEvent", { type: "char", text: "\r" });
        send("Input.dispatchKeyEvent", { type: "keyUp", key: i.key, windowsVirtualKeyCode: code });
      }
    },
    stop() {
      ws.onclose = null;
      send("Page.stopScreencast");
      ws.close();
    },
  };
}
