import { timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import {
  type Context,
  checkIdFile,
  getPerson,
  MAX_ID_IMAGE_BYTES,
  PdError,
  setIdDocumentBytes,
} from "@broker-break/core";
import { Hono, type Context as HonoContext } from "hono";
import { serveStatic } from "hono/bun";
import { CSP, errorReply, securityHeaders } from "./http";

/**
 * Adding a redacted ID from a phone. The dashboard listens on this computer
 * only, so a phone can't reach it. When a person asks for a phone link, a
 * second, tiny server starts on the local network that does one thing: take
 * one photo for one person. It needs a random one-time code that's in the
 * link's #fragment (so it's never in a URL a server or proxy logs), it closes
 * after one upload, ten minutes or a cancel, and it serves no other data or
 * route of the app (only the phone page and its scripts). Only one link is
 * open at a time.
 */

export interface PhoneUploadOptions {
  /** Port for the phone server. 4322 by default. */
  port?: number;
  /** Address to listen on while a link is open. All interfaces by default, so the phone can reach it. */
  hostname?: string;
  /** This computer's address on the network, for the link. Detected when not given (not inside a container). */
  advertiseHost?: string;
  /** Running in a container, where the detected address is the container's, not the computer's. */
  inContainer?: boolean;
  /** The built dashboard; the phone page is its phone.html. */
  webDir?: string;
  /** How long a link works. Ten minutes by default. */
  ttlMs?: number;
}

/**
 * waiting: for the phone. received: the redacted ID is saved. photo: the
 * phone sent the photo as taken, to be covered on the computer; it's held in
 * memory (never on disk) until the dashboard saves or closes, or five minutes pass.
 */
export type PhoneLinkState = "waiting" | "received" | "photo" | "expired";

interface Link {
  id: string;
  token: Buffer;
  personId: string;
  expires: number;
  state: PhoneLinkState;
  badTries: number;
  /** The photo as taken, while it waits to be covered on the computer. */
  photo?: { bytes: Uint8Array; type: string };
}

const TOKEN_HEADER = "x-upload-token";
const MAX_BAD_TRIES = 10;
const DEFAULT_TTL_MS = 10 * 60_000;
const PHOTO_HOLD_MS = 5 * 60_000;
const HOST_RE =
  /^(?:\d{1,3}(?:\.\d{1,3}){3}|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*)$/i;

const random = (bytes: number) => Buffer.from(crypto.getRandomValues(new Uint8Array(bytes)));

/** The computer's address on a home or office network: the first private IPv4 address. */
export function detectLanAddress(): string | undefined {
  const isPrivate = (a: string) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a);
  for (const list of Object.values(networkInterfaces())) {
    for (const i of list ?? []) {
      if (i.family === "IPv4" && !i.internal && isPrivate(i.address)) return i.address;
    }
  }
  return undefined;
}

export class PhoneUploads {
  #link: Link | null = null;
  #server: ReturnType<typeof Bun.serve> | null = null;
  #timer: ReturnType<typeof setTimeout> | null = null;
  readonly #port: number;
  readonly #ttl: number;

  constructor(
    private readonly ctx: Context,
    private readonly opts: PhoneUploadOptions = {},
  ) {
    this.#port = opts.port ?? 4322;
    this.#ttl = opts.ttlMs ?? DEFAULT_TTL_MS;
  }

  /** Whether a phone can be offered, and the address the link will use. */
  info() {
    const host = this.opts.advertiseHost || (this.opts.inContainer ? undefined : detectLanAddress());
    return { host: host ?? null, container: Boolean(this.opts.inContainer) };
  }

  /**
   * Opens a one-time link for one person's redacted ID, closing any link
   * already open. `host` overrides the detected address (the person can
   * correct it in the dashboard).
   */
  open(personId: string, host?: string, now = Date.now()) {
    getPerson(this.ctx, personId, { reveal: false });
    const address = (host?.trim() || this.info().host || "").toLowerCase();
    if (!address) {
      throw new PdError("phone_no_address", "Enter this computer's address on your network, like 192.168.1.20.");
    }
    if (!HOST_RE.test(address)) throw new PdError("phone_bad_address", "That doesn't look like a network address.");
    this.close();
    this.#listen();
    const token = random(32);
    const link: Link = {
      id: random(9).toString("base64url"),
      token,
      personId,
      expires: now + this.#ttl,
      state: "waiting",
      badTries: 0,
    };
    this.#link = link;
    this.#timer = setTimeout(() => this.#end(link, "expired"), this.#ttl);
    return {
      id: link.id,
      url: `http://${address}:${this.#port}/#${token.toString("base64url")}`,
      expiresAt: new Date(link.expires).toISOString(),
    };
  }

  /** How a link stands. A link that's gone (closed, replaced, or from before a restart) reads as expired. */
  status(id: string, now = Date.now()): { state: PhoneLinkState } {
    const l = this.#link;
    if (!l || l.id !== id) return { state: "expired" };
    if (now >= l.expires && (l.state === "waiting" || l.state === "photo")) this.close();
    return { state: l.state };
  }

  /** The photo the phone sent to be covered here. Only the dashboard (signed in) reads it. */
  photo(id: string, now = Date.now()) {
    const l = this.#link;
    if (l?.id === id && l.photo && this.status(id, now).state === "photo") return l.photo;
    throw new PdError("phone_photo_not_found", "That photo is gone. Take it again with a new link.");
  }

  /** Forgets a photo waiting for this person once their covered ID is saved. */
  savedFor(personId: string) {
    if (this.#link?.personId === personId && this.#link.state === "photo") this.close();
  }

  /** Closes a link by its id (if it's still the open one) and forgets its photo. */
  discard(id: string) {
    if (this.#link?.id === id) this.close();
  }

  /** Closes the open link (if any) and the phone server, and forgets any photo it held. */
  close() {
    const l = this.#link;
    if (!l) return;
    this.#end(l, "expired");
    if (l.state === "photo") l.state = "expired";
    l.photo?.bytes.fill(0);
    l.photo = undefined;
  }

  /** Whether the phone server is listening. For tests. */
  get listening() {
    return this.#server !== null;
  }

  #end(link: Link, state: PhoneLinkState) {
    if (this.#link !== link) return;
    if (link.state === "waiting") link.state = state;
    link.token.fill(0);
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    // The finished link stays readable (status) until the next one; only the server goes.
    this.#server?.stop();
    this.#server = null;
    // A photo waiting to be covered is forgotten when the link's time is up.
    if (state === "photo") this.#timer = setTimeout(() => this.close(), Math.max(0, link.expires - Date.now()));
  }

  #listen() {
    if (this.#server) return;
    try {
      this.#server = Bun.serve({
        port: this.#port,
        hostname: this.opts.hostname ?? "0.0.0.0",
        maxRequestBodySize: MAX_ID_IMAGE_BYTES + 64 * 1024,
        fetch: this.app().fetch,
      });
    } catch {
      throw new PdError("phone_port_busy", `Port ${this.#port} is in use, so a phone can't connect.`);
    }
  }

  /**
   * Checks the one-time code. Only a code of the right length counts as a
   * wrong try, so a stray request without one (another page in the browser
   * poking the port) can't use up the tries and close the link.
   */
  #check(given: string | undefined, now = Date.now()): Link {
    const l = this.#link;
    const bad = () => new PdError("phone_link_not_found", "This link has expired. Make a new one on the computer.");
    if (l?.state !== "waiting") throw bad();
    if (now >= l.expires) {
      this.#end(l, "expired");
      throw bad();
    }
    const token = Buffer.from(given ?? "", "base64url");
    if (token.length !== l.token.length) throw bad();
    if (!timingSafeEqual(token, l.token)) {
      if (++l.badTries >= MAX_BAD_TRIES) this.#end(l, "expired");
      throw bad();
    }
    return l;
  }

  /** The phone server's routes: the phone page, its scripts, and the two calls it makes. */
  app() {
    const app = new Hono();
    app.onError(errorReply);
    app.use("*", async (c, next) => {
      // Only the phone page itself calls the API; a cross-site request is turned away before it counts.
      const site = c.req.header("sec-fetch-site");
      if (c.req.path.startsWith("/api/") && site && site !== "same-origin" && site !== "none") {
        return c.json({ error: { code: "cross_site", message: "Requests from other sites aren't allowed." } }, 403);
      }
      // Nothing the phone server says is worth caching; its page is stricter than the dashboard's.
      c.header("Cache-Control", "no-store");
      c.header(
        "Content-Security-Policy",
        `${CSP.replace("form-action 'self'", "form-action 'none'")}; connect-src 'self'`,
      );
      await next();
    });
    app.use("*", securityHeaders);

    app.get("/api/link", (c) => {
      const l = this.#check(c.req.header(TOKEN_HEADER));
      const p = getPerson(this.ctx, l.personId, { reveal: false });
      return c.json({ displayName: p.displayName, expiresAt: new Date(l.expires).toISOString() });
    });
    // A custom header can't be sent cross-site without a preflight this server never answers.
    // The phone sends either the covered ID (upload) or the photo as taken, to cover on the computer (photo).
    const receive = (kind: "upload" | "photo") => async (c: HonoContext) => {
      const l = this.#check(c.req.header(TOKEN_HEADER));
      const bytes = new Uint8Array(await c.req.arrayBuffer());
      // The upload can take a while; if the link was cancelled, replaced or timed out meanwhile, drop it.
      if (this.#link !== l || l.state !== "waiting" || Date.now() >= l.expires) {
        throw new PdError("phone_link_not_found", "This link was closed on the computer. Make a new one there.");
      }
      // From the check above to here nothing awaits, so a second upload can't slip in between.
      if (kind === "upload") {
        setIdDocumentBytes(this.ctx, l.personId, bytes);
        this.#end(l, "received");
      } else {
        l.photo = { bytes, type: checkIdFile(bytes, { allowPdf: false }).type };
        // The photo as taken gets a short window of its own, from now, to be covered on the computer.
        l.expires = Date.now() + PHOTO_HOLD_MS;
        this.#end(l, "photo");
      }
      return c.json({ received: true });
    };
    app.post("/api/upload", receive("upload"));
    app.post("/api/photo", receive("photo"));
    app.all("/api/*", (c) => c.json({ error: { code: "not_found", message: "No such route." } }, 404));

    const web = this.opts.webDir;
    if (web && existsSync(join(web, "phone.html"))) {
      const page = readFileSync(join(web, "phone.html"), "utf8");
      app.use("/assets/*", serveStatic({ root: web }));
      app.get("/", (c) => c.html(page));
    }
    app.all("*", (c) => c.text("Not found", 404));
    return app;
  }
}
