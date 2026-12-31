import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WALL_NOTE, wallNotes } from "../src/ad-walls";
import { GATE_NOTE, NOT_OPENED } from "../src/home-network";
import { closeHostBrowser, hostDevtools, usesGate } from "../src/host";
import { clearLiveOverlays, showLiveWall } from "../src/live";
import { browserLaunch, DENY_NOTE, permissionNote, playwrightMcpServer } from "../src/mcp";

const base = { cacheDir: "/tmp/cache", xvfb: "/usr/bin/Xvfb" };

describe("how the agent's Chromium starts", () => {
  test("headed on a virtual screen on Linux without one, never announcing automation", () => {
    const l = browserLaunch({ ...base, platform: "linux", display: false });
    expect(l.virtualScreen).toBe(true);
    expect(l.launchOptions.headless).toBe(false);
    expect(l.launchOptions.ignoreDefaultArgs).toContain("--enable-automation");
    expect(l.launchOptions.args).toContain("--disable-blink-features=AutomationControlled");
    expect(l.launchOptions.args).toContain("--disk-cache-dir=/tmp/cache");
  });

  test("turns down every permission prompt instead of showing it", () => {
    expect(browserLaunch({ ...base, platform: "linux", display: false }).launchOptions.args).toContain(
      "--deny-permission-prompts",
    );
  });

  test("uses a real screen when there is one, and headless only as a last resort", () => {
    const headed = { virtualScreen: false, launchOptions: { headless: false } };
    expect(browserLaunch({ ...base, platform: "darwin", display: false })).toMatchObject(headed);
    expect(browserLaunch({ ...base, platform: "linux", display: true })).toMatchObject(headed);
    expect(browserLaunch({ ...base, platform: "linux", display: false, xvfb: null }).launchOptions.headless).toBe(true);
  });

  test("the server keeps the profile it's given, in an empty environment", () => {
    const s = playwrightMcpServer({ outputDir: "/tmp/out", dataDir: "/data" });
    expect(s.command).toBe("env");
    expect(s.args[0]).toBe("-i");
    expect(s.args.join(" ")).toContain("--data-dir /data");
    expect(s.args.join(" ")).not.toContain("--isolated");
  });

  test("drives Chrome on the person's computer instead, when a run has it", () => {
    const s = playwrightMcpServer({
      outputDir: "/tmp/out",
      dataDir: "/data",
      executablePath: "/usr/bin/chromium",
      cdpEndpoint: "ws://192.168.65.254:23456/devtools/browser/abc",
    });
    const args = s.args.join(" ");
    expect(args).toContain("--cdp-endpoint ws://192.168.65.254:23456/devtools/browser/abc");
    expect(args).not.toContain("--executable-path");
  });
});

describe("Chrome on the person's computer", () => {
  const answer = (body: unknown, ok = true) =>
    (async () => new Response(JSON.stringify(body), { status: ok ? 200 : 500 })) as unknown as typeof fetch;

  test("its DevTools address is the computer's, whatever name Chrome gives itself", async () => {
    const fetched: string[] = [];
    const f = (async (url: string) => {
      fetched.push(url);
      return new Response(JSON.stringify({ webSocketDebuggerUrl: "ws://localhost:23456/devtools/browser/0f-ab" }));
    }) as unknown as typeof fetch;
    expect(await hostDevtools("192.168.65.254", 23456, f)).toBe("ws://192.168.65.254:23456/devtools/browser/0f-ab");
    expect(fetched).toEqual(["http://192.168.65.254:23456/json/version"]);
  });

  test("anything else is not an answer yet", async () => {
    expect(await hostDevtools("10.0.0.1", 1, answer({}))).toBeNull();
    expect(await hostDevtools("10.0.0.1", 1, answer({ webSocketDebuggerUrl: "ws://x/devtools/page/1" }))).toBeNull();
    expect(
      await hostDevtools("10.0.0.1", 1, answer({ webSocketDebuggerUrl: "ws://x/devtools/browser/1" }, false)),
    ).toBeNull();
    const down = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    expect(await hostDevtools("10.0.0.1", 1, down)).toBeNull();
  });

  test("closing asks Chrome to quit, and a Chrome that's gone is fine", async () => {
    const got: unknown[] = [];
    const server = Bun.serve({
      port: 0,
      fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response("no", { status: 400 })),
      websocket: {
        message(ws, m) {
          const msg = JSON.parse(String(m));
          got.push(msg);
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
        },
      },
    });
    try {
      await closeHostBrowser(`ws://127.0.0.1:${server.port}/devtools/browser/x`);
      expect(got).toEqual([{ id: 1, method: "Browser.close" }]);
    } finally {
      server.stop(true);
    }
    await closeHostBrowser(`ws://127.0.0.1:${server.port}/devtools/browser/x`, 1_000);
  });
});

describe("Chrome on the computer and the gate", () => {
  test("it's asked for an address of its own computer in a tab that's closed again", async () => {
    const got: { method: string; params: { url?: string; targetId?: string } }[] = [];
    const server = Bun.serve({
      port: 0,
      fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response("no", { status: 400 })),
      websocket: {
        message(ws, m) {
          const msg = JSON.parse(String(m));
          got.push(msg);
          ws.send(JSON.stringify({ method: "Target.targetCreated" }));
          ws.send(JSON.stringify({ id: msg.id, result: { targetId: "T" } }));
        },
      },
    });
    const ports: number[] = [];
    const gate = (did: boolean) => ({
      askedForLoopback: async (port: number) => {
        ports.push(port);
        return did;
      },
    });
    const endpoint = `ws://127.0.0.1:${server.port}/devtools/browser/x`;
    try {
      expect(await usesGate(endpoint, gate(true), 1_000)).toBe(true);
      expect(got.map((g) => g.method)).toEqual(["Target.createTarget", "Target.closeTarget"]);
      expect(got[0]!.params.url).toBe(`http://127.0.0.1:${ports[0]}/`);
      expect(got[1]!.params.targetId).toBe("T");
      expect(await usesGate(endpoint, gate(false), 1_000)).toBe(false);
    } finally {
      server.stop(true);
    }
  });
});

describe("turning down sites' permission requests", () => {
  const load = () => require("../src/deny-permissions.cjs").default as (a: { page: unknown }) => Promise<void>;
  const fakePage = (grant: (p: string[]) => Promise<void>) => {
    const context = { grantPermissions: grant };
    return { context: () => context };
  };

  test("denies every permission once per context, and a failure never stops the tab", async () => {
    const deny = load();
    const calls: string[][] = [];
    const page = fakePage(async (p) => {
      calls.push(p);
    });
    await deny({ page });
    await deny({ page });
    expect(calls).toEqual([[]]);

    const out = mkdtempSync(join(tmpdir(), "pd-deny-"));
    const prev = process.env.PD_DENY_NOTE;
    process.env.PD_DENY_NOTE = join(out, DENY_NOTE);
    try {
      expect(permissionNote(out)).toBeNull();
      await deny({ page: fakePage(() => Promise.reject(new Error("not supported"))) });
      const note = permissionNote(out);
      expect(note?.summary).toContain("permission");
      expect(note?.body).toContain("not supported");
    } finally {
      if (prev === undefined) delete process.env.PD_DENY_NOTE;
      else process.env.PD_DENY_NOTE = prev;
      rmSync(out, { recursive: true, force: true });
    }
  });

  test("the note shows each reason once", () => {
    const out = mkdtempSync(join(tmpdir(), "pd-deny-"));
    writeFileSync(join(out, DENY_NOTE), "same\nsame\n");
    expect(permissionNote(out)?.body.endsWith("same")).toBe(true);
    expect(permissionNote(out)?.body.split("same").length).toBe(2);
    rmSync(out, { recursive: true, force: true });
  });
});

describe("clearing what covers the agent's page", () => {
  const live = { port: 4321, token: "t" } as Parameters<typeof clearLiveOverlays>[0];
  test("asks the bridge, with its token, and passes back what it removed", async () => {
    let asked = "";
    const fake = (async (url: string, init: RequestInit) => {
      asked = `${init.method} ${url} ${(init.headers as Record<string, string>).authorization}`;
      return Response.json({ hidden: ['dialog: "Unlock more content"', 7], unlocked: true });
    }) as unknown as typeof fetch;
    expect(await clearLiveOverlays(live, fake)).toEqual({ hidden: ['dialog: "Unlock more content"'], unlocked: true });
    expect(asked).toBe("POST http://127.0.0.1:4321/overlays Bearer t");
  });

  test("puts an ad wall back when there's one", async () => {
    const asked: string[] = [];
    const answer = (shown: number) =>
      (async (url: string) => {
        asked.push(url);
        return Response.json({ shown });
      }) as unknown as typeof fetch;
    expect(await showLiveWall(live, answer(2))).toBe(true);
    expect(await showLiveWall(live, answer(0))).toBe(false);
    expect(asked[0]).toBe("http://127.0.0.1:4321/wall");
  });

  test("the run's log says which ad walls were hidden, and when it couldn't look", () => {
    const out = mkdtempSync(join(tmpdir(), "pd-walls-"));
    expect(wallNotes(out)).toEqual([]);
    const walls = {
      "a.example": { words: 'dialog: "Unlock more content"', times: 3 },
      "b.example": { words: 'div: "View a short ad"', times: 1 },
    };
    writeFileSync(join(out, WALL_NOTE), JSON.stringify({ walls, problem: "it broke" }));
    const [hidden, failed] = wallNotes(out);
    expect(hidden).toEqual({
      summary: "Hid the ad wall on 2 sites",
      body: 'a.example: dialog: "Unlock more content". It came back, and was hidden 3 times\nb.example: div: "View a short ad"',
    });
    expect(failed?.body).toContain("it broke");
    for (const odd of ["{", "null", '{"walls":{"a.example":3}}']) {
      writeFileSync(join(out, WALL_NOTE), odd);
      expect(wallNotes(out)).toEqual([{ summary: "Couldn't read which ad walls the browser hid" }]);
    }
    rmSync(out, { recursive: true, force: true });
  });

  test("says why it couldn't", async () => {
    const none = (async () => new Response(null, { status: 409 })) as unknown as typeof fetch;
    await expect(clearLiveOverlays(live, none)).rejects.toThrow(/No tab/);
    await expect(clearLiveOverlays({ ...live, port: 0 })).rejects.toThrow(/isn't listening/);
  });
});

describe("what the agent's browser opens", () => {
  const {
    default: guard,
    isWebPage,
    REFUSED,
  } = require("../src/web-only.cjs") as {
    default: (a: { page: unknown }) => Promise<void>;
    isWebPage: (address: string) => boolean;
    REFUSED: string;
  };

  test("web pages and a blank tab, and no other kind of address", () => {
    for (const a of ["https://broker.example/s?n=jane", "HTTP://broker.example", "about:blank", "data:text/html,hi"]) {
      expect(isWebPage(a)).toBe(true);
    }
    for (const a of [
      "about:config",
      "chrome://settings",
      "ftp://broker.example/",
      "mailto:jane@example.com",
      "x:y:z",
      "",
    ]) {
      expect(isWebPage(a)).toBe(false);
    }
  });

  test("every tab's goto is guarded, and keeps working for web pages", async () => {
    const opened: unknown[][] = [];
    const page = {
      async goto(...args: unknown[]) {
        opened.push(args);
        return "response";
      },
    };
    await guard({ page });
    expect(await page.goto("https://broker.example/", { timeout: 1 })).toBe("response");
    await expect(page.goto("about:config")).rejects.toThrow(REFUSED);
    expect(opened).toEqual([["https://broker.example/", { timeout: 1 }]]);
  });

  test("says in plain words why the gate didn't open an address", async () => {
    const out = mkdtempSync(join(tmpdir(), "pd-gate-note-"));
    const file = join(out, GATE_NOTE);
    const before = process.env.PD_GATE_NOTE;
    process.env.PD_GATE_NOTE = file;
    writeFileSync(file, "home earlier.example\n");
    const failing = async (error: string, noted: string) => {
      const page = {
        async goto(..._: unknown[]) {
          appendFileSync(file, noted);
          throw new Error(error);
        },
      };
      await guard({ page });
      return page.goto("https://broker.example/").catch((e: Error) => e.message);
    };
    try {
      expect(await failing("net::ERR_TUNNEL_CONNECTION_FAILED", "home 10.0.0.1\n")).toBe(NOT_OPENED.home);
      expect(await failing("NS_ERROR_PROXY_FORBIDDEN", "not_found broker.example\n")).toBe(NOT_OPENED.not_found);
      // Nothing new noted, or a failure of another kind while something else was: the browser's own words.
      expect(await failing("net::ERR_TUNNEL_CONNECTION_FAILED", "")).toContain("ERR_TUNNEL");
      expect(await failing("net::ERR_ABORTED", "home 10.0.0.1\n")).toContain("ERR_ABORTED");
    } finally {
      if (before === undefined) delete process.env.PD_GATE_NOTE;
      else process.env.PD_GATE_NOTE = before;
      rmSync(out, { recursive: true, force: true });
    }
  });
});
