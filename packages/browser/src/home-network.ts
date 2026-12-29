import { lookup as systemLookup } from "node:dns/promises";
import { appendFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { BlockList, connect, createServer, isIP, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import type { BrowserEngine } from "@broker-break/core/browser-profile";

/**
 * Keeps the agent's browser off the home network. The browser sends
 * everything through a small gate (an ordinary HTTP proxy) that Broker Break
 * runs beside it. The gate looks a site's name up once, checks every address
 * it got, and connects to those very addresses, so the answer can't change
 * between the check and the connection. Whatever brings the browser to an
 * address goes the same way: a link, a redirect, a picture, a script, a
 * frame or a web socket.
 *
 * Only the browser goes through it. Broker Break's own connections (the live
 * view, Chrome on the person's computer, a model on the home network, mail)
 * don't. If the gate stops, the browser reaches nothing.
 *
 * It can't know a home device by an address the whole internet can reach,
 * which some have with IPv6: only the ones on this machine's own networks.
 */

/** Special-purpose IPv4 ranges (IANA): this network, private, shared, loopback, link-local, tests, multicast and reserved. */
const CLOSED_IPV4 = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/4",
  "240.0.0.0/4",
];
/** The only IPv6 range handed out for the internet, and what's set aside inside it. */
const OPEN_IPV6 = ["2000::/3"];
const CLOSED_IPV6 = ["2001::/23", "2001:db8::/32", "2002::/16", "3fff::/20"];
/** IPv6 ways of writing an IPv4 address: mapped, and translated on networks without IPv4 (NAT64). */
const IPV4_IN_IPV6 = ["::ffff:0:0/96", "64:ff9b::/96"];

function ranges(list: readonly string[], family: "ipv4" | "ipv6") {
  const out = new BlockList();
  for (const range of list) {
    const [address, bits] = range.split("/");
    out.addSubnet(address!, Number(bits), family);
  }
  return out;
}
const closed4 = ranges(CLOSED_IPV4, "ipv4");
const open6 = ranges(OPEN_IPV6, "ipv6");
const closed6 = ranges(CLOSED_IPV6, "ipv6");
const carries4 = ranges(IPV4_IN_IPV6, "ipv6");

const GROUPS = 8;
const GROUP_BITS = 16;
const BYTE_BITS = 8;
const BYTE = 0xff;

/** An IPv6 address as its eight numbers. */
function groupsOf(address: string): number[] {
  // The URL parser writes every form the same way, with a trailing IPv4 part as hex.
  const plain = new URL(`http://[${address}]`).hostname.slice(1, -1);
  const [head = "", tail] = plain.split("::");
  const read = (part: string) => (part ? part.split(":").map((g) => Number.parseInt(g, GROUP_BITS)) : []);
  if (tail === undefined) return read(head);
  const [start, end] = [read(head), read(tail)];
  return [...start, ...new Array<number>(GROUPS - start.length - end.length).fill(0), ...end];
}

const ipv4At = (address: string) =>
  groupsOf(address)
    .slice(-2)
    .flatMap((g) => [g >> BYTE_BITS, g & BYTE])
    .join(".");

/** Whether an IP address is one on the internet, not on this machine or a network it's on. `own` adds networks. */
export function isPublicAddress(address: string, own?: BlockList): boolean {
  const family = isIP(address);
  if (family === 4) return !closed4.check(address, "ipv4") && !own?.check(address, "ipv4");
  // A zone ("%eth0") only ever goes with an address of a network this machine is on.
  if (family !== 6 || address.includes("%")) return false;
  if (carries4.check(address, "ipv6")) return isPublicAddress(ipv4At(address), own);
  return open6.check(address, "ipv6") && !closed6.check(address, "ipv6") && !own?.check(address, "ipv6");
}

/** The networks this machine is on, for IPv6, where a home's devices can have internet addresses. */
function ownNetworks() {
  const cidrs = Object.values(networkInterfaces()).flatMap((all) => all ?? []);
  return ranges(
    cidrs.flatMap((n) => (n.family === "IPv6" && n.cidr ? [n.cidr] : [])),
    "ipv6",
  );
}

const isUnspecified = (address: string) => address === "0.0.0.0" || address === "::";

/* The note -------------------------------------------------------------------- */

/** In a run's output folder: the addresses the gate didn't open, and why (web-only.cjs reads it too). */
export const GATE_NOTE = ".addresses-not-opened";
/** A page can ask for addresses without end; the note stops growing here. */
const MAX_NOTE_BYTES = 64_000;
const HOSTS_SHOWN = 5;
/** Longer than any real host name. */
const MAX_HOST = 253;

/** Why an address wasn't opened. "home": it's on the home network. The rest are ordinary failures. */
export type NotOpened = "home" | "not_found" | "no_answer";

/** What the run's log says when a page tried an address on the home network, or null when none did. */
export function homeNetworkNote(outputDir: string): { summary: string; body: string } | null {
  const file = join(outputDir, GATE_NOTE);
  if (!existsSync(file)) return null;
  const hosts = new Set(
    readFileSync(file, "utf8")
      .split("\n")
      .map((line) => line.split(" "))
      .flatMap(([why, host]) => (why === "home" && host ? [host] : [])),
  );
  if (!hosts.size) return null;
  const shown = [...hosts].slice(0, HOSTS_SHOWN);
  const rest = hosts.size - shown.length;
  return {
    summary: "Kept the browser off your home network",
    body: `A page, or the agent, tried to open an address on this computer or your home network. The browser opens sites on the internet only, so nothing there was reached and the run carried on. Some ordinary sites try this too, to check for bots. Not opened:\n${shown.join("\n")}${rest ? `\nand ${rest} more` : ""}`,
  };
}

/* The browsers ---------------------------------------------------------------- */

/** WebRTC connects past a proxy unless told not to. Chrome has had both names for this. */
export const CHROMIUM_GATE_ARGS = ["--webrtc-ip-handling-policy", "--force-webrtc-ip-handling-policy"].map(
  (name) => `${name}=disable_non_proxied_udp`,
);

/** Firefox goes past a proxy for this computer's own addresses, for WebRTC, and when the proxy fails, unless told not to. */
const FIREFOX_GATE_PREFS = {
  "network.proxy.allow_hijacking_localhost": true,
  "network.proxy.no_proxies_on": "",
  "network.proxy.failover_direct": false,
  "media.peerconnection.ice.proxy_only": true,
} as const;

type LaunchOptions = { args?: string[]; firefoxUserPrefs?: Record<string, unknown> };

/** A browser's launch options with the gate as its only way out. */
export function throughGate<T extends LaunchOptions>(engine: BrowserEngine, launch: T, gate: Pick<Gate, "url">) {
  // Playwright sends this computer's own addresses to the proxy too, unless told to bypass it.
  const proxied = { ...launch, proxy: { server: gate.url } };
  return engine === "camoufox"
    ? { ...proxied, firefoxUserPrefs: { ...launch.firefoxUserPrefs, ...FIREFOX_GATE_PREFS } }
    : { ...proxied, args: [...(launch.args ?? []), ...CHROMIUM_GATE_ARGS] };
}

/* The gate -------------------------------------------------------------------- */

const SECOND = 1000;
const HEAD_TIMEOUT_MS = 30 * SECOND;
const CONNECT_TIMEOUT_MS = 15 * SECOND;
const MAX_HEAD_BYTES = 64 * 1024;
const HEAD_END = "\r\n\r\n";
const HTTP_PORT = 80;
const LOOPBACK = "127.0.0.1";
/**
 * Where the gate for Chrome on the person's computer listens, inside the
 * container. compose.yaml publishes it on that computer alone, on whichever
 * port is free, and scripts/host-browser.sh (.ps1) asks Docker which.
 */
export const HOST_GATE_PORT = 14321;
const EVERY_INTERFACE = "0.0.0.0";
/** Between the browser and the gate only, or replaced here: each request gets a connection of its own. */
const HOP_HEADERS = /^(?:proxy-connection|proxy-authorization|connection|keep-alive):/i;

export interface GateOptions {
  /** A fixed port, open to other machines too (HOST_GATE_PORT). A free one on this machine alone when left out. */
  port?: number;
  /** The run's output folder, to note unopened addresses in (GATE_NOTE). */
  notesIn?: string;
  /** Tests pass their own. */
  lookup?: (host: string) => Promise<string[]>;
  dial?: (address: string, port: number) => Socket;
}

export interface Gate {
  port: number;
  /** The proxy's address, for the browser. */
  url: string;
  /** Notes unopened addresses in this run's output folder from now on. */
  noteIn(outputDir: string): void;
  /**
   * Whether a browser asked the gate for this port of its own computer, which
   * is what a browser would keep from a proxy. It's told no, like any other,
   * but not noted. False if it doesn't ask in time.
   */
  askedForLoopback(port: number, timeoutMs: number): Promise<boolean>;
  close(): Promise<void>;
}

const WORDS: Record<NotOpened, { status: string; says: string }> = {
  home: {
    status: "403 Forbidden",
    says: "Broker Break didn't open this address: it's on this computer or the home network, and the agent's browser opens sites on the internet only.",
  },
  not_found: { status: "502 Bad Gateway", says: "This site wasn't found: its name has no address." },
  no_answer: { status: "504 Gateway Timeout", says: "This site didn't answer." },
};

class Unopened extends Error {
  constructor(readonly why: NotOpened) {
    super(WORDS[why].says);
  }
}

const lookupAll = async (host: string) =>
  (await systemLookup(host, { all: true, verbatim: true })).map((a) => a.address);

/** "example.com:443" or "[2001:db8::1]:443". */
function hostAndPort(target: string) {
  const m = /^(?:\[([^\]]+)\]|([^:/]+)):(\d{1,5})$/.exec(target);
  return m ? { host: (m[1] ?? m[2])!, port: Number(m[3]) } : null;
}

/** What a request to the proxy asks for, or null when it isn't one a browser sends a proxy. */
function readRequest(head: string) {
  const [first = "", ...headers] = head.split("\r\n");
  const [method = "", target = "", version] = first.split(" ");
  if (!version?.startsWith("HTTP/1.")) return null;
  if (method === "CONNECT") {
    const to = hostAndPort(target);
    return to && { ...to, tunnel: true, head: "" };
  }
  const url = URL.parse(target);
  if (url?.protocol !== "http:") return null;
  const kept = headers.filter((h) => !HOP_HEADERS.test(h));
  return {
    host: url.hostname.replace(/^\[|\]$/g, ""),
    port: Number(url.port) || HTTP_PORT,
    tunnel: false,
    head: [`${method} ${url.pathname}${url.search} ${version}`, ...kept, "Connection: close"].join("\r\n") + HEAD_END,
  };
}

const answer = (status: string, says: string) =>
  [
    `HTTP/1.1 ${status}`,
    "Content-Type: text/plain; charset=utf-8",
    `Content-Length: ${Buffer.byteLength(says)}`,
    "Connection: close",
  ].join("\r\n") +
  HEAD_END +
  says;

/** Starts the gate. */
export async function startGate(opts: GateOptions = {}): Promise<Gate> {
  const lookup = opts.lookup ?? lookupAll;
  const dial = opts.dial ?? ((host: string, port: number) => connect({ host, port }));
  const own = ownNetworks();
  const open = new Set<Socket>();
  const track = (s: Socket) => {
    open.add(s);
    s.once("close", () => open.delete(s));
    // Every failure ends in "close"; without a listener it would end the process.
    s.on("error", () => {});
    return s;
  };

  let notesIn = opts.notesIn;
  const noteUnopened = (why: NotOpened, host: string) => {
    if (!notesIn) return;
    const file = join(notesIn, GATE_NOTE);
    try {
      if (existsSync(file) && statSync(file).size > MAX_NOTE_BYTES) return;
      appendFileSync(file, `${why} ${host.replace(/[^\w.:-]/g, "?").slice(0, MAX_HOST)}\n`, { mode: 0o600 });
    } catch (e) {
      console.error("home-network: couldn't note an address:", (e as Error).message);
    }
  };

  /** Loopback ports a browser is expected to ask for (askedForLoopback). */
  const expected = new Map<number, () => void>();

  /** The addresses to connect to, each one checked. One closed address closes the name. */
  const addressesOf = async (host: string) => {
    if (isIP(host)) {
      if (!isPublicAddress(host, own)) throw new Unopened("home");
      return [host];
    }
    const found = await lookup(host).catch(() => []);
    // An ad-blocking DNS server answers "0.0.0.0" for a name it blocks: nobody's address.
    if (found.every(isUnspecified)) throw new Unopened("not_found");
    if (!found.every((a) => isPublicAddress(a, own))) throw new Unopened("home");
    return found;
  };

  const reach = (address: string, port: number) =>
    new Promise<Socket | null>((resolve) => {
      const socket = track(dial(address, port));
      const timer = setTimeout(() => socket.destroy(), CONNECT_TIMEOUT_MS);
      socket.once("connect", () => {
        clearTimeout(timer);
        resolve(socket);
      });
      socket.once("close", () => {
        clearTimeout(timer);
        resolve(null);
      });
    });

  const siteFor = async (host: string, port: number) => {
    for (const address of await addressesOf(host)) {
      const socket = await reach(address, port);
      if (socket) return socket;
    }
    throw new Unopened("no_answer");
  };

  const serve = async (client: Socket, head: string, rest: Buffer) => {
    const asked = readRequest(head);
    if (!asked) {
      client.end(answer("400 Bad Request", "This is the way out of Broker Break's browser, not a site."));
      return;
    }
    let site: Socket;
    try {
      site = await siteFor(asked.host, asked.port);
    } catch (e) {
      const { why, message } = e as Unopened;
      const seen = asked.host === LOOPBACK ? expected.get(asked.port) : undefined;
      if (seen) seen();
      else noteUnopened(why, asked.host);
      client.end(answer(WORDS[why].status, message));
      return;
    }
    client.once("close", () => site.destroy());
    site.once("close", () => client.end());
    if (client.destroyed) {
      site.destroy();
      return;
    }
    if (asked.tunnel) client.write(`HTTP/1.1 200 Connection established${HEAD_END}`);
    else site.write(asked.head);
    if (rest.length) site.write(rest);
    client.pipe(site);
    site.pipe(client);
  };

  const server = createServer((client) => {
    track(client);
    let got = Buffer.alloc(0);
    const timer = setTimeout(() => client.destroy(), HEAD_TIMEOUT_MS);
    client.once("close", () => clearTimeout(timer));
    const onData = (chunk: Buffer) => {
      got = Buffer.concat([got, chunk]);
      const end = got.indexOf(HEAD_END);
      if (end < 0) {
        if (got.length > MAX_HEAD_BYTES) client.destroy();
        return;
      }
      clearTimeout(timer);
      client.off("data", onData);
      client.pause();
      void serve(client, got.subarray(0, end).toString("latin1"), got.subarray(end + HEAD_END.length));
    };
    client.on("data", onData);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 0, opts.port ? EVERY_INTERFACE : LOOPBACK, resolve);
  });
  const { port } = server.address() as { port: number };
  return {
    port,
    url: `http://${LOOPBACK}:${port}`,
    noteIn: (outputDir) => {
      notesIn = outputDir;
    },
    askedForLoopback: (asked, timeoutMs) =>
      new Promise((resolve) => {
        const done = (did: boolean) => {
          clearTimeout(timer);
          expected.delete(asked);
          resolve(did);
        };
        const timer = setTimeout(() => done(false), timeoutMs);
        expected.set(asked, () => done(true));
      }),
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        for (const s of open) s.destroy();
      }),
  };
}
