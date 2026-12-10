import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isHelperToken, PdError } from "@broker-break/core";
import type { Hono, Context as HonoContext, Next } from "hono";
import { serveStatic } from "hono/bun";
import { z } from "zod";

/** What both servers (the dashboard and the phone link) share: error replies and security headers. */

export const CSP =
  "default-src 'self'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

const NOT_FOUND = /not_found$/;

/** A PdError is the caller's fault (404 for a *_not_found code); anything else is logged and hidden. */
export function errorReply(e: Error, c: HonoContext) {
  if (e instanceof PdError) {
    // The field, when there is one, lets the dashboard mark the control the error is about.
    const field = typeof e.details?.field === "string" ? { field: e.details.field } : {};
    return c.json({ error: { code: e.code, message: e.message, ...field } }, NOT_FOUND.test(e.code) ? 404 : 400);
  }
  console.error(e);
  return c.json({ error: { code: "internal", message: "Something went wrong." } }, 500);
}

/** Sets the security headers after the route runs. A route that set its own policy (sandboxed files) keeps it. */
export async function securityHeaders(c: HonoContext, next: Next) {
  await next();
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Referrer-Policy", "no-referrer");
  c.header("X-Frame-Options", "DENY");
  if (!c.res.headers.has("Content-Security-Policy")) c.header("Content-Security-Policy", CSP);
}

/** The names the dashboard answers to: this computer's, and any the person added. */
export const dashboardHosts = (extra: string[] = []) =>
  new Set(["localhost", "127.0.0.1", "[::1]", ...extra.map((h) => h.toLowerCase())]);

/** Refuses requests for any other name, which stops DNS rebinding. */
export const hostGuard = (hosts: Set<string>) => async (c: HonoContext, next: Next) => {
  const host = (c.req.header("host") ?? "").replace(/:\d+$/, "").toLowerCase();
  if (!hosts.has(host)) return c.text("Unknown host", 421);
  await next();
};

/**
 * Only the dashboard's own pages may call the API: not another site, not
 * even for a GET, and a change must carry the X-Broker-Break header (a
 * cross-site page can't send it).
 */
export function sameSiteRefusal(c: HonoContext, hosts: Set<string>) {
  const site = c.req.header("sec-fetch-site");
  const origin = c.req.header("origin");
  const originHost = origin ? (URL.parse(origin)?.hostname ?? "").toLowerCase() : null;
  if (
    (site && site !== "same-origin" && site !== "none") ||
    (originHost !== null && !hosts.has(originHost) && !hosts.has(`[${originHost}]`))
  ) {
    return c.json({ error: { code: "cross_site", message: "Requests from other sites aren't allowed." } }, 403);
  }
  if (c.req.method !== "GET" && c.req.header("x-broker-break") !== "1") {
    return c.json({ error: { code: "csrf", message: "Missing X-Broker-Break header." } }, 403);
  }
  return null;
}

/** The built dashboard at /, every other path its index page (the app routes it in the browser). */
export function serveWeb(app: Hono, webDir: string) {
  if (!existsSync(join(webDir, "index.html"))) return;
  const index = readFileSync(join(webDir, "index.html"), "utf8");
  app.use("/*", serveStatic({ root: webDir }));
  // A missing script (an old tab after an upgrade) is a 404, not the page, which would fail to load as a module.
  app.get("/assets/*", (c) => c.text("Not found", 404));
  app.get("*", (c) => c.html(index));
}

/** The helper on the computer: its token instead of a session. */
export const helperGuard = (tokenHash: string) => async (c: HonoContext, next: Next) => {
  const given = c.req.header("authorization")?.replace(/^Bearer /, "");
  if (!isHelperToken(given, tokenHash)) {
    return c.json({ error: { code: "unauthorized", message: "Not the helper." } }, 401);
  }
  await next();
  c.header("Cache-Control", "no-store");
};

/** How far a helper job got, as the helper reports it (?state=). */
export const HelperProgressState = z.enum(["running", "done", "failed"]);
