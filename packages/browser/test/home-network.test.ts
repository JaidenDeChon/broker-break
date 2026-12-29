import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { type AddressInfo, connect, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHROMIUM_GATE_ARGS,
  GATE_NOTE,
  type Gate,
  type GateOptions,
  HOST_GATE_PORT,
  homeNetworkNote,
  isPublicAddress,
  startGate,
  throughGate,
} from "../src/home-network";

const SITE = "93.184.215.14";

describe("which addresses are on the internet", () => {
  test("ordinary ones, however they're written", () => {
    for (const a of ["8.8.8.8", "172.15.0.1", "172.32.0.1", "192.169.0.1", "100.63.0.1", "100.128.0.1", SITE]) {
      expect(isPublicAddress(a), a).toBe(true);
    }
    for (const a of ["2606:4700:4700::1111", "2a00:1450::5", "::ffff:8.8.8.8", "64:ff9b::808:808"]) {
      expect(isPublicAddress(a), a).toBe(true);
    }
  });

  test("not this computer's, a home network's or a reserved one", () => {
    for (const a of [
      ...["127.0.0.1", "127.8.8.8", "0.0.0.0", "10.0.0.1", "172.16.0.1", "172.31.255.255", "192.168.1.1"],
      ...["169.254.169.254", "100.64.0.1", "192.0.0.1", "198.18.0.1", "224.0.0.251", "255.255.255.255"],
      ...["::1", "::", "fe80::1", "fe80::1%eth0", "fd12::1", "fc00::1", "fec0::1", "ff02::fb", "2001:db8::1"],
      // An IPv4 address inside an IPv6 one.
      ...["::ffff:192.168.1.1", "::ffff:7f00:1", "::127.0.0.1", "64:ff9b::7f00:1", "2002:c0a8:101::1"],
      ...["", "localhost", "8.8.8"],
    ]) {
      expect(isPublicAddress(a), a).toBe(false);
    }
  });
});

describe("the gate", () => {
  let dir: string;
  let site: Server;
  let gate: Gate;
  /** What reached the site, and every address the gate connected to. */
  let got: string[];
  let dialed: string[];
  let names: Record<string, string[]>;

  const start = async (opts: GateOptions = {}) => {
    const { port } = site.address() as AddressInfo;
    gate = await startGate({
      notesIn: dir,
      lookup: async (host) => names[host] ?? Promise.reject(new Error("ENOTFOUND")),
      dial: (address, asked) => {
        dialed.push(`${address} ${asked}`);
        return connect({ host: "127.0.0.1", port });
      },
      ...opts,
    });
  };
  /** Sends the gate raw text and resolves with all it answers. */
  const send = (...parts: string[]) =>
    new Promise<string>((resolve) => {
      let out = "";
      const s = connect({ host: "127.0.0.1", port: gate.port }, () => {
        for (const p of parts) s.write(p);
      });
      s.on("data", (d) => {
        out += d;
      });
      s.on("error", () => {});
      s.on("close", () => resolve(out));
    });
  const visit = (url: string) => send(`GET ${url} HTTP/1.1\r\nHost: x\r\nProxy-Connection: keep-alive\r\n\r\n`);
  const tunnel = (to: string) => send(`CONNECT ${to} HTTP/1.1\r\nHost: ${to}\r\n\r\n`, "hello\r\n\r\n");

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "pd-gate-"));
    got = [];
    dialed = [];
    names = { "site.example": [SITE], "home.example": ["192.168.1.1"] };
    site = createServer((s) => {
      s.on("error", () => {});
      s.once("data", (d) => {
        got.push(String(d));
        s.end("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 2\r\n\r\nhi");
      });
    });
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    await start();
  });
  afterEach(async () => {
    await gate.close();
    site.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("opens a site on the internet, with the browser's own request", async () => {
    expect(await visit("http://site.example/a?b=c")).toEndWith("hi");
    expect(got[0]).toBe("GET /a?b=c HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
    expect(await tunnel("site.example:443")).toStartWith("HTTP/1.1 200 Connection established\r\n\r\nHTTP/1.1 200 OK");
    expect(got[1]).toBe("hello\r\n\r\n");
    expect(dialed).toEqual([`${SITE} 80`, `${SITE} 443`]);
    expect(homeNetworkNote(dir)).toBeNull();
  });

  test("connects to the address it checked, and checks again each time", async () => {
    const answers = [[SITE], ["10.0.0.7"]];
    await gate.close();
    await start({ lookup: async () => answers.shift()! });
    expect(await visit("http://changes.example/")).toEndWith("hi");
    expect(await visit("http://changes.example/")).toStartWith("HTTP/1.1 403");
    expect(dialed).toEqual([`${SITE} 80`]);
  });

  test("never connects to this computer or the home network, and says so in the run's log", async () => {
    names["both.example"] = [SITE, "fd00::1"];
    for (const host of [
      "127.0.0.1:8080",
      "2130706433",
      "[::1]:3000",
      "[::ffff:10.0.0.1]",
      "home.example",
      "both.example",
    ]) {
      expect(await visit(`http://${host}/`), host).toStartWith("HTTP/1.1 403");
      expect(await tunnel(/:\d+$/.test(host) ? host : `${host}:443`), host).toMatch(/^HTTP\/1\.1 (403|502)/);
    }
    expect(dialed).toEqual([]);
    const note = homeNetworkNote(dir);
    expect(note?.summary).toBe("Kept the browser off your home network");
    expect(note?.body).toContain("127.0.0.1\n");
    expect(note?.body).toContain("and 1 more");
  });

  test("a site that isn't there or doesn't answer is no home address", async () => {
    // An ad-blocking DNS server's answer for a name it blocks.
    names["ads.example"] = ["0.0.0.0"];
    names["down.example"] = [SITE];
    expect(await visit("http://nowhere.example/")).toContain("wasn't found");
    expect(await visit("http://ads.example/")).toContain("wasn't found");
    await gate.close();
    await start({ dial: () => connect({ host: "127.0.0.1", port: 1 }) });
    expect(await visit("http://down.example/")).toContain("didn't answer");
    expect(homeNetworkNote(dir)).toBeNull();
  });

  test("a connection that can't even start is a site that doesn't answer", async () => {
    await gate.close();
    await start({
      dial: () => {
        throw new Error("no");
      },
    });
    expect(await visit("http://site.example/")).toContain("didn't answer");
  });

  test("tries a site's other addresses when one doesn't answer", async () => {
    names["two.example"] = ["8.8.4.4", SITE];
    await gate.close();
    const { port } = site.address() as AddressInfo;
    await start({ dial: (address) => connect({ host: "127.0.0.1", port: address === SITE ? port : 1 }) });
    expect(await visit("http://two.example/")).toEndWith("hi");
  });

  test("answers nothing but a browser's request to a proxy", async () => {
    for (const first of [
      "GET / HTTP/1.1",
      "GET ftp://site.example/ HTTP/1.1",
      "CONNECT site.example HTTP/1.1",
      "CONNECT site.example:0 HTTP/1.1",
      "CONNECT site.example:70000 HTTP/1.1",
      "hi",
    ]) {
      expect(await send(`${first}\r\n\r\n`), first).toStartWith("HTTP/1.1 400");
    }
    expect(dialed).toEqual([]);
  });

  test("knows a browser that sends it its own computer's addresses", async () => {
    const asked = gate.askedForLoopback(34567, 5_000);
    await visit("http://127.0.0.1:34567/");
    expect(await asked).toBe(true);
    expect(await gate.askedForLoopback(34567, 10)).toBe(false);
    expect(homeNetworkNote(dir)).toBeNull();
  });

  test("the note names no more than a few addresses, in plain characters", () => {
    expect(homeNetworkNote(join(dir, "none"))).toBeNull();
    writeFileSync(join(dir, GATE_NOTE), "home a\nhome a\nno_answer c\n");
    expect(homeNetworkNote(dir)?.body).toEndWith("Not opened:\na");
  });
});

describe("browsers behind the gate", () => {
  const gate = { url: "http://127.0.0.1:5000" };
  test("each is told to use it for everything", () => {
    const chromium = throughGate("chromium", { args: ["--x"] }, gate);
    expect(chromium).toEqual({ args: ["--x", ...CHROMIUM_GATE_ARGS], proxy: { server: gate.url } });
    const camoufox = throughGate("camoufox", { firefoxUserPrefs: { a: 1 } }, gate);
    expect(camoufox.proxy).toEqual({ server: gate.url });
    expect(camoufox.firefoxUserPrefs).toMatchObject({ a: 1, "network.proxy.allow_hijacking_localhost": true });
  });

  test("Chrome on the computer is started the same way, through the port Docker publishes", () => {
    const root = join(import.meta.dir, "..", "..", "..");
    const read = (...path: string[]) => readFileSync(join(root, ...path), "utf8");
    expect(read("compose.yaml")).toContain(`- "127.0.0.1::${HOST_GATE_PORT}"`);
    for (const script of ["host-browser.sh", "host-browser.ps1"]) {
      const text = read("scripts", script);
      expect(text).toContain(`docker compose port app ${HOST_GATE_PORT}`);
      for (const arg of [...CHROMIUM_GATE_ARGS, "--proxy-server=", "<-loopback>"]) expect(text).toContain(arg);
    }
  });
});
