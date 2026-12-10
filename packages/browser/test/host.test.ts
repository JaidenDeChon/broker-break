import { describe, expect, test } from "bun:test";
import { findHostChrome } from "../src/host";
import { hostHelper } from "../src/host-helper";
import { freePort } from "../src/live";

/** A stand-in for Chrome's DevTools endpoint on this machine. */
function fakeChrome(version: unknown) {
  return Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) =>
      new URL(req.url).pathname === "/json/version" ? Response.json(version) : new Response("", { status: 404 }),
  });
}

describe("Chrome on the person's computer", () => {
  test("is found when the helper's Chrome answers on its port", async () => {
    const server = fakeChrome({ Browser: "Chrome/143.0.1", webSocketDebuggerUrl: "ws://x/devtools/browser/1" });
    try {
      const chrome = await findHostChrome(server.port);
      expect(chrome).toMatchObject({ port: server.port, browser: "Chrome/143.0.1" });
      expect(chrome?.endpoint).toBe(`http://${chrome?.host}:${server.port}`);
    } finally {
      server.stop(true);
    }
  });

  test("isn't, when nothing listens or something else answers", async () => {
    expect(await findHostChrome(await freePort())).toBeNull();
    const server = fakeChrome({ hello: "not chrome" });
    try {
      expect(await findHostChrome(server.port)).toBeNull();
    } finally {
      server.stop(true);
    }
  });
});

describe("the helper a person downloads", () => {
  test("the Mac one is an app whose launcher stays runnable once unzipped, on the app's port", () => {
    const h = hostHelper("mac", 9444);
    expect(h.name).toBe("Broker Break Chrome.zip");
    const text = h.bytes.toString("latin1");
    expect(text).toContain("Broker Break Chrome.app/Contents/MacOS/launcher");
    expect(text).toContain("--remote-debugging-port=9444");
    // The central directory records the launcher as rwxr-xr-x.
    const at = h.bytes.indexOf(Buffer.from("PK\x01\x02", "latin1"), 0);
    const second = h.bytes.indexOf(Buffer.from("PK\x01\x02", "latin1"), at + 4);
    expect((h.bytes.readUInt32LE(second + 38) >>> 16) & 0o777).toBe(0o755);
  });

  test("the Windows one opens Chrome on the port and adds itself to Startup", () => {
    const text = hostHelper("windows", 9444).bytes.toString();
    expect(text).toContain("--remote-debugging-port=9444");
    expect(text).toContain("Startup");
    expect(text).toContain("\r\n");
  });
});
