import { PdError } from "@broker-break/core";
import type { Context as HonoContext, Next } from "hono";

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
