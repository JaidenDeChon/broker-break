import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type BrowserEngine, processAlive, thisProcess } from "@broker-break/core/browser-profile";
import { SCREEN } from "./mcp";

/**
 * The agent's browser, live in the dashboard. Beside each open browser runs a
 * small bridge (live-bridge.cjs) on a port on this machine only, which needs
 * a secret token; the browser registers both in the data folder. The
 * dashboard streams its screen through the bridge and sends the person's
 * clicks and keys back, the same way for Chromium and Camoufox.
 */

export interface LiveBrowser {
  /** Stays the same for the browser's life; names its file. */
  id: string;
  /** "<pid> <start time>" of the process that owns the browser. */
  owner: string;
  port: number;
  startedAt: string;
  /** run: an agent run's browser. person: one a person opened from the dashboard. */
  kind: "run" | "person";
  /** The agent run it belongs to, when one does. */
  run?: string;
  /** The site a person opened it for. */
  site?: string;
  /** The task a person opened it from. */
  task?: string;
  /** Opens its bridge (live-bridge.cjs). */
  token: string;
  /** chromium or camoufox. */
  engine: BrowserEngine;
}

const ID = /^[a-z0-9-]{1,40}$/;

/**
 * Registers a browser, with a new token for its bridge and no port yet (the
 * bridge writes its port in when it listens). Returns the entry's file, the
 * token, and the function that removes the entry.
 */
export function registerLive(dir: string, b: Omit<LiveBrowser, "owner" | "startedAt" | "port" | "token">) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${b.id}.json`);
  const token = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url");
  const entry: LiveBrowser = { ...b, port: 0, token, owner: thisProcess(), startedAt: new Date().toISOString() };
  writeFileSync(file, JSON.stringify(entry), { mode: 0o600 });
  return { file, token, unregister: () => rmSync(file, { force: true }) };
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

/** Starts Xvfb on a free display and waits until it takes connections. */
export async function startVirtualScreen(size: { width: number; height: number } = SCREEN) {
  const x = Bun.spawn(
    ["Xvfb", "-displayfd", "1", "-nolisten", "tcp", "-screen", "0", `${size.width}x${size.height}x24`],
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
  /** The page's size in CSS pixels. */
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

/** The bridge beside a live browser (live-bridge.cjs), loaded into the MCP server and person.ts. */
export const LIVE_BRIDGE = join(import.meta.dir, "live-bridge.cjs");

/**
 * Connects to a live browser's bridge: streams the screen of its newest tab
 * to `onFrame` and returns how to send input, and to stop. `onClose` fires
 * when the browser closes.
 */
export async function watchLive(
  b: Pick<LiveBrowser, "port" | "token">,
  onFrame: (f: Frame) => void,
  onPage: (p: { url: string; title: string }) => void,
  onClose: () => void = () => {},
) {
  // No port yet: the browser hasn't opened a tab. The dashboard tries again.
  if (!b.port) throw new Error("The browser has no page open.");
  const base = `http://127.0.0.1:${b.port}`;
  const headers = { authorization: `Bearer ${b.token}` };
  const stop = new AbortController();
  let stopped = false;
  const res = await fetch(`${base}/watch`, { headers, signal: stop.signal });
  if (!res.ok || !res.body) throw new Error("Couldn't connect to the browser.");
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  void (async () => {
    let buffered = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffered += value;
        let end = buffered.indexOf("\n");
        while (end >= 0) {
          const m = JSON.parse(buffered.slice(0, end));
          buffered = buffered.slice(end + 1);
          if (m.type === "frame") onFrame({ data: m.data, width: m.width, height: m.height });
          else if (m.type === "page") onPage({ url: String(m.url), title: String(m.title ?? "") });
          else if (m.type === "idle") stop.abort();
          end = buffered.indexOf("\n");
        }
      }
    } catch {
      // Stopped, or the browser went away.
    }
    // The browser closed, or its last tab did (the agent's closes when idle and
    // reopens on its next step): the dashboard reconnects to whatever is open then.
    if (!stopped) onClose();
  })();
  // One at a time, so typed text and the Enter after it arrive in order.
  let sending = Promise.resolve();
  return {
    input(i: LiveInput) {
      sending = sending
        .then(() => fetch(`${base}/input`, { method: "POST", headers, body: JSON.stringify(i) }))
        .then(
          () => {},
          () => {},
        );
    },
    stop() {
      stopped = true;
      stop.abort();
    },
  };
}

/** What clear_overlays hid on a page. */
export interface ClearedOverlays {
  /** Each element hidden, in words: its role and the start of its text. */
  hidden: string[];
  /** Whether the page had been kept from scrolling or clicking, and no longer is. */
  unlocked: boolean;
}

/** How long the page gets to answer. One that doesn't has stopped working. */
const PAGE_ANSWER_MS = 15_000;
/** The most things one answer lists. */
const MAX_LISTED = 20;

/** Asks a live browser's bridge to do something to the tab it shows. Throws with the reason when it can't. */
async function askPage(b: LiveBrowser, path: "/overlays" | "/wall", fetchImpl: typeof fetch) {
  if (!b.port) throw new Error("The browser's live view isn't listening yet.");
  const res = await fetchImpl(`http://127.0.0.1:${b.port}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${b.token}` },
    signal: AbortSignal.timeout(PAGE_ANSWER_MS),
  });
  if (res.status === 409) throw new Error("No tab is open.");
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(typeof body.error === "string" ? body.error : `The browser answered ${res.status}.`);
  return body;
}

/** Hides what covers the tab a browser's live view shows (overlays.cjs, through its bridge): ad walls, pop-ups, backdrops. */
export async function clearLiveOverlays(b: LiveBrowser, fetchImpl: typeof fetch = fetch): Promise<ClearedOverlays> {
  const { hidden, unlocked } = await askPage(b, "/overlays", fetchImpl);
  return {
    hidden: Array.isArray(hidden) ? hidden.filter((h): h is string => typeof h === "string").slice(0, MAX_LISTED) : [],
    unlocked: unlocked === true,
  };
}

/** Puts back the ad wall hidden on that tab, so its ad can be watched. Whether there was one. */
export async function showLiveWall(b: LiveBrowser, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  return Number((await askPage(b, "/wall", fetchImpl)).shown) > 0;
}
