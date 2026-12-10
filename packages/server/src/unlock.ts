import {
  helperTokenHash,
  type Paths,
  PdError,
  sodiumReady,
  unlockVault,
  unlockWithRecoveryCode,
} from "@broker-break/core";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import {
  dashboardHosts,
  errorReply,
  HelperProgressState,
  helperGuard,
  hostGuard,
  sameSiteRefusal,
  securityHeaders,
  serveWeb,
} from "./http";

export interface UnlockOptions {
  port?: number;
  hostname?: string;
  allowedHosts?: string[];
  webDir?: string;
  /** Tests: how long a wrong passphrase waits before the next try. */
  wrongDelayMs?: number;
  helperTokenHash?: string;
}

/** What the helper said about a job while the app was locked, for the app to record once it opens. */
export interface HeldProgress {
  id: string;
  state: "running" | "done" | "failed";
  log: string;
}

const UnlockBody = z.union([
  z.object({ passphrase: z.string().min(1).max(1024) }),
  // A forgotten passphrase: the code shown at install (or under Settings > Backups).
  z.object({ recoveryCode: z.string().min(1).max(200) }),
]);

/**
 * In passphrase mode, after every start: the dashboard's address shows an
 * Unlock page until the passphrase is typed, then the real dashboard takes
 * its place (pd serve waits for the unlocked key, then stops this). Nothing
 * else answers: no data can be read while the key is locked anyway.
 */
export function createUnlockApp(paths: Paths, opts: UnlockOptions = {}) {
  const hosts = dashboardHosts(opts.allowedHosts);
  const app = new Hono();
  // A job that restarted the app (a new key file) reports its end here; it's kept until the app opens.
  let held: HeldProgress | null = null;
  app.onError(errorReply);
  app.use("*", hostGuard(hosts));
  app.use("*", securityHeaders);
  app.use("/api/*", async (c, next) => {
    const refused = sameSiteRefusal(c, hosts);
    if (refused) return refused;
    await next();
    c.header("Cache-Control", "no-store");
  });
  // One try at a time, and a pause after a wrong one, on top of the passphrase's own slow hashing.
  let trying = false;
  app.get("/api/session", (c) => c.json({ signedIn: false, needsPassword: false, hasPasskeys: false, locked: true }));
  app.post("/api/unlock", async (c) => {
    const parsed = UnlockBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw new PdError("bad_request", "Type the passphrase.", { field: "passphrase" });
    const given = parsed.data;
    const field = "passphrase" in given ? "passphrase" : "recoveryCode";
    if (trying) throw new PdError("busy", "Still checking the last try.");
    trying = true;
    try {
      await sodiumReady;
      if ("passphrase" in given) unlockVault(paths, given.passphrase);
      else unlockWithRecoveryCode(paths, given.recoveryCode);
      return c.json({ unlocked: true });
    } catch (e) {
      await Bun.sleep(opts.wrongDelayMs ?? 1500);
      // Aimed at the box it's about, so the page marks it.
      if (e instanceof PdError && e.code !== "busy") throw new PdError(e.code, e.message, { ...e.details, field });
      throw e;
    } finally {
      trying = false;
    }
  });
  app.all("/api/*", (c) =>
    c.json({ error: { code: "vault_locked", message: "Broker Break is locked. Unlock it first." } }, 423),
  );
  const helper = new Hono();
  helper.use("*", helperGuard(opts.helperTokenHash ?? helperTokenHash()));
  helper.post("/check-in", (c) => c.json({ job: null }));
  helper.post("/jobs/:id", bodyLimit({ maxSize: 64 * 1024 }), async (c) => {
    const state = HelperProgressState.safeParse(c.req.query("state"));
    if (!state.success) throw new PdError("bad_request", "state must be running, done or failed.");
    held = { id: c.req.param("id"), state: state.data, log: await c.req.text() };
    return c.json({ held: true });
  });
  app.route("/helper", helper);
  if (opts.webDir) serveWeb(app, opts.webDir);
  return Object.assign(app, { held: () => held });
}

/** Serves the Unlock page on the dashboard's port. */
export function serveUnlock(paths: Paths, opts: UnlockOptions = {}) {
  const app = createUnlockApp(paths, opts);
  const server = Bun.serve({ port: opts.port ?? 4321, hostname: opts.hostname ?? "127.0.0.1", fetch: app.fetch });
  return { stop: () => server.stop(true), held: app.held };
}
