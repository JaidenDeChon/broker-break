import { describe, expect, test } from "bun:test";
import { findHostChrome } from "../src/host";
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
