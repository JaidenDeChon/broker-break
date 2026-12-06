import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  addIdentifier,
  addPerson,
  type Context,
  completeTask,
  createBackup,
  editPerson,
  evidenceFor,
  exposureTrend,
  getDiscordSetup,
  getPerson,
  householdOverview,
  listBrokers,
  listingDetail,
  listJurisdictions,
  listListings,
  listMessages,
  listPeople,
  listTasks,
  listUserSettings,
  PdError,
  parseIdentifierKind,
  readEvidence,
  recentActivity,
  removeIdentifier,
  removePerson,
  resendTaskMessage,
  setOptOutEmail,
  setUserSetting,
  status,
} from "@broker-break/core";
import { Hono, type Context as HonoContext } from "hono";
import { serveStatic } from "hono/bun";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { hasPassword, SESSION_COOKIE, SESSION_HOURS, Sessions, setPassword } from "./auth";
import { lastTick } from "./scheduler";

/**
 * The dashboard's API, over the same core library as pd. It listens on
 * localhost only. Every route but login needs a session; every change needs
 * the X-Broker-Break header (a cross-site page can't send it), and requests
 * whose Host isn't a local name are refused, which stops DNS rebinding.
 */

export interface AppOptions {
  /** Hostnames the dashboard answers to, besides localhost and 127.0.0.1. */
  allowedHosts?: string[];
  /** The built dashboard, served at /. */
  webDir?: string;
  /** Runs the scheduler once, now. */
  runNow?: () => Promise<unknown>;
  /** Mark cookies Secure (when served over https by a proxy). */
  secureCookies?: boolean;
}

const NOT_FOUND = /not_found$/;

export function createApp(ctx: Context, opts: AppOptions = {}) {
  const sessions = new Sessions(ctx);
  const hosts = new Set(["localhost", "127.0.0.1", "[::1]", ...(opts.allowedHosts ?? [])]);
  const app = new Hono();

  app.onError((e, c) => {
    if (e instanceof PdError) {
      return c.json({ error: { code: e.code, message: e.message } }, NOT_FOUND.test(e.code) ? 404 : 400);
    }
    console.error(e);
    return c.json({ error: { code: "internal", message: "Something went wrong." } }, 500);
  });

  app.use("*", async (c, next) => {
    const host = (c.req.header("host") ?? "").replace(/:\d+$/, "").toLowerCase();
    if (!hosts.has(host)) return c.text("Unknown host", 421);
    await next();
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
    c.header("X-Frame-Options", "DENY");
    c.header(
      "Content-Security-Policy",
      "default-src 'self'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
  });

  const api = new Hono();
  api.use("*", async (c, next) => {
    if (c.req.method !== "GET" && c.req.header("x-broker-break") !== "1") {
      return c.json({ error: { code: "csrf", message: "Missing X-Broker-Break header." } }, 403);
    }
    const open = c.req.path.endsWith("/session") || c.req.path.endsWith("/login") || c.req.path.endsWith("/setup");
    if (!open && !sessions.valid(getCookie(c, SESSION_COOKIE))) {
      return c.json({ error: { code: "unauthorized", message: "Sign in first." } }, 401);
    }
    await next();
    c.header("Cache-Control", "no-store");
  });

  const startSession = (c: HonoContext, token: string) =>
    setCookie(c, SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: "Strict",
      secure: Boolean(opts.secureCookies),
      path: "/",
      maxAge: SESSION_HOURS * 3600,
    });

  /* Session ---------------------------------------------------------------- */

  api.get("/session", (c) =>
    c.json({ signedIn: sessions.valid(getCookie(c, SESSION_COOKIE)), needsPassword: !hasPassword(ctx) }),
  );
  // First run only: set the password from the dashboard. Afterward it's changed with pd.
  api.post("/setup", async (c) => {
    if (hasPassword(ctx)) throw new PdError("already_set", "A password is already set.");
    const { password } = await c.req.json<{ password: string }>();
    await setPassword(ctx, String(password ?? ""));
    startSession(c, await sessions.login(String(password)));
    return c.json({ signedIn: true });
  });
  api.post("/login", async (c) => {
    const { password } = await c.req.json<{ password: string }>();
    startSession(c, await sessions.login(String(password ?? "")));
    return c.json({ signedIn: true });
  });
  api.post("/logout", (c) => {
    sessions.logout(getCookie(c, SESSION_COOKIE));
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return c.json({ signedIn: false });
  });

  /* Overview -------------------------------------------------------------- */

  api.get("/status", (c) => c.json({ ...status(ctx), schedulerLastTick: lastTick(ctx) }));
  api.get("/overview", (c) => c.json(householdOverview(ctx)));
  api.get("/trend", (c) => c.json(exposureTrend(ctx, Math.min(365, Number(c.req.query("days") ?? 90) || 90))));
  api.get("/jurisdictions", (c) => c.json(listJurisdictions()));
  api.get("/brokers", (c) => c.json(listBrokers(ctx)));
  api.get("/activity", (c) =>
    c.json(recentActivity(ctx, { limit: Number(c.req.query("limit") ?? 200), actor: c.req.query("actor") })),
  );
  api.post("/scheduler/run", async (c) => {
    if (!opts.runNow) throw new PdError("no_scheduler", "The scheduler isn't running in this process.");
    void opts.runNow();
    return c.json({ started: true });
  });
  api.get("/backup", (c) => {
    const data = createBackup(ctx);
    const name = `broker-break-${new Date().toISOString().slice(0, 10)}.bbbackup`;
    return c.body(new Uint8Array(data), 200, {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename="${name}"`,
    });
  });

  /* People --------------------------------------------------------------- */

  api.get("/people", (c) => c.json(listPeople(ctx)));
  api.post("/people", async (c) => {
    const body = await c.req.json<{
      displayName: string;
      jurisdiction: string;
      consent: boolean;
      identifiers?: { kind: string; value: string; current?: boolean }[];
      optOutEmail?: string;
    }>();
    const p = addPerson(ctx, {
      displayName: body.displayName,
      jurisdiction: body.jurisdiction,
      consent: Boolean(body.consent),
      identifiers: (body.identifiers ?? []).map((i) => ({ ...i, kind: parseIdentifierKind(i.kind) })),
    });
    if (body.optOutEmail) setOptOutEmail(ctx, p.id, body.optOutEmail);
    return c.json(getPerson(ctx, p.id, { reveal: false }), 201);
  });
  api.get("/people/:id", (c) => c.json(getPerson(ctx, c.req.param("id"), { reveal: c.req.query("reveal") === "1" })));
  api.patch("/people/:id", async (c) => {
    const body = await c.req.json<{
      displayName?: string;
      jurisdiction?: string;
      consent?: boolean;
      active?: boolean;
      optOutEmail?: string;
    }>();
    const id = c.req.param("id");
    const out = editPerson(ctx, id, body);
    if (body.optOutEmail) setOptOutEmail(ctx, id, body.optOutEmail);
    return c.json(body.optOutEmail ? { ...out, hasOptOutEmail: true } : out);
  });
  api.delete("/people/:id", (c) => c.json(removePerson(ctx, c.req.param("id"))));
  api.post("/people/:id/identifiers", async (c) => {
    const body = await c.req.json<{ kind: string; value: string; current?: boolean }>();
    return c.json(addIdentifier(ctx, c.req.param("id"), { ...body, kind: parseIdentifierKind(body.kind) }), 201);
  });
  api.delete("/people/:id/identifiers/:identifierId", (c) =>
    c.json(removeIdentifier(ctx, c.req.param("id"), c.req.param("identifierId"))),
  );

  /* Listings, evidence, tasks, messages ----------------------------------- */

  api.get("/listings", (c) => c.json(listListings(ctx, { personId: c.req.query("person") })));
  api.get("/listings/:id", (c) => c.json(listingDetail(ctx, c.req.param("id"))));
  api.get("/evidence/:owner", (c) => {
    const e = evidenceFor(ctx, c.req.param("owner"));
    const bytes = readEvidence(ctx, e.path, e.ownerId);
    const ext =
      e.path
        .replace(/\.sealed$/, "")
        .split(".")
        .pop() ?? "";
    const type =
      { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", html: "text/plain" }[ext] ??
      "application/octet-stream";
    return c.body(new Uint8Array(bytes), 200, { "Content-Type": type, "Content-Security-Policy": "sandbox" });
  });
  api.get("/tasks", (c) =>
    c.json(listTasks(ctx, { all: c.req.query("all") === "1", personId: c.req.query("person") })),
  );
  api.post("/tasks/:id/done", async (c) => {
    const body = await c.req.json<{ decision?: string }>().catch(() => ({}) as { decision?: string });
    return c.json(completeTask(ctx, c.req.param("id"), { decision: body.decision }));
  });
  api.get("/messages", (c) => c.json({ discord: Boolean(getDiscordSetup(ctx)), messages: listMessages(ctx) }));
  api.post("/tasks/:id/resend", (c) => c.json(resendTaskMessage(ctx, c.req.param("id"))));

  /* Settings ------------------------------------------------------------- */

  api.get("/settings", (c) => c.json(listUserSettings(ctx, c.req.query("person") ?? "")));
  api.put("/settings/:key", async (c) => {
    const { value, person } = await c.req.json<{ value: string | number | boolean; person?: string }>();
    return c.json(setUserSetting(ctx, c.req.param("key"), String(value), person ?? ""));
  });

  app.route("/api", api);

  if (opts.webDir && existsSync(join(opts.webDir, "index.html"))) {
    app.use("/*", serveStatic({ root: opts.webDir }));
    app.get("*", serveStatic({ path: join(opts.webDir, "index.html") }));
  }
  return app;
}
