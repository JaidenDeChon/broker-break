import { audit, type Context, getSetting, PdError, setSetting } from "@broker-break/core";
import { clearPasskeys, hasPasskey } from "./passkeys";

/**
 * Dashboard login: one household password, hashed with Argon2id. Sessions
 * live in memory (a restart signs everyone out) and are named by a random
 * token in an HttpOnly, SameSite=Strict cookie.
 */

const HASH_KEY = "dashboard.password_hash";
export const SESSION_COOKIE = "bb_session";
export const SESSION_HOURS = 12;
const MAX_FAILURES = 5;
const LOCKOUT_MS = 60_000;

export const hasPassword = (ctx: Context) => Boolean(getSetting<string>(ctx.db, HASH_KEY));

function checkStrength(password: string) {
  if (password.length < 10) throw new PdError("weak_password", "Use at least 10 characters.", { field: "password" });
}

/**
 * Sets or changes the password (pd dashboard password). Sessions from the old
 * password stop working, and passkeys are removed (see clearPasskeys).
 */
export async function setPassword(ctx: Context, password: string) {
  checkStrength(password);
  const hash = await Bun.password.hash(password, { algorithm: "argon2id" });
  setSetting(ctx.db, HASH_KEY, hash);
  clearPasskeys(ctx);
  audit(ctx.db, ctx.actor, "dashboard.password", "settings", HASH_KEY);
}

/**
 * First run only, from the dashboard. Hashing takes a moment, so the
 * "no password yet" check runs again after it, synchronously with the write:
 * when two first-run requests race, only one of them sets the password.
 */
export async function setFirstPassword(ctx: Context, password: string) {
  checkStrength(password);
  if (hasPassword(ctx)) throw new PdError("already_set", "A password is already set.");
  const hash = await Bun.password.hash(password, { algorithm: "argon2id" });
  if (hasPassword(ctx)) throw new PdError("already_set", "A password is already set.");
  setSetting(ctx.db, HASH_KEY, hash);
  audit(ctx.db, ctx.actor, "dashboard.password", "settings", HASH_KEY);
}

/**
 * Changes the password from the dashboard, given the current one (checked
 * behind the same lockout as signing in). Other sessions end; the caller
 * signs this browser in again. Passkeys stay unless `removePasskeys`
 * (when someone else may have learned the password, they may have added one).
 * Forgetting it is what `pd dashboard password` is for.
 */
export async function changePassword(
  ctx: Context,
  sessions: Sessions,
  current: string,
  next: string,
  removePasskeys = false,
) {
  await sessions.checkPassword(current).catch((e) => {
    throw e instanceof PdError && e.code === "bad_password" ? new PdError(e.code, e.message, { field: "current" }) : e;
  });
  checkStrength(next);
  const hash = await Bun.password.hash(next, { algorithm: "argon2id" });
  setSetting(ctx.db, HASH_KEY, hash);
  if (removePasskeys) clearPasskeys(ctx);
  audit(ctx.db, "dashboard", "dashboard.password", "settings", HASH_KEY, { from: "dashboard", removePasskeys });
}

interface Session {
  expires: number;
  /** The password hash at sign-in: changing the password ends the session. */
  hash: string;
  /** The passkey it signed in with, if any: removing that passkey ends the session. */
  passkeyId?: string;
}

/**
 * The dashboard only listens on localhost, so the one household password
 * has one lockout: tries are checked one at a time, and after five wrong
 * ones in a row every try waits a minute.
 */
export class Sessions {
  readonly #sessions = new Map<string, Session>();
  #failures = 0;
  #lockedUntil = 0;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly ctx: Context) {}

  /** Signs in with the password. */
  async login(password: string, now = Date.now()): Promise<string> {
    const hash = await this.checkPassword(password, now);
    audit(this.ctx.db, "dashboard", "dashboard.login", "session", null);
    return this.#issue(hash, now);
  }

  /**
   * Checks the password, one try at a time and behind the lockout, without
   * signing in. Adding a passkey asks for it again. Answers the current hash.
   */
  checkPassword(password: string, now = Date.now()): Promise<string> {
    const attempt = this.#queue.then(() => this.#check(password, now));
    this.#queue = attempt.catch(() => undefined);
    return attempt;
  }

  /** Signs in after a passkey was verified. */
  loginWithPasskey(passkeyId: string, now = Date.now()): string {
    const hash = getSetting<string>(this.ctx.db, HASH_KEY);
    if (!hash) throw new PdError("no_password", "Set a dashboard password first.");
    audit(this.ctx.db, "dashboard", "dashboard.login", "session", null, { passkey: passkeyId });
    return this.#issue(hash, now, passkeyId);
  }

  #issue(hash: string, now: number, passkeyId?: string): string {
    const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    this.#sessions.set(token, { expires: now + SESSION_HOURS * 3_600_000, hash, passkeyId });
    return token;
  }

  async #check(password: string, now: number): Promise<string> {
    if (Math.max(now, Date.now()) < this.#lockedUntil) {
      throw new PdError("locked", "Too many tries. Wait a minute and try again.");
    }
    const hash = getSetting<string>(this.ctx.db, HASH_KEY);
    if (!hash) throw new PdError("no_password", "Set a dashboard password first.");
    if (!(await Bun.password.verify(password, hash))) {
      if (++this.#failures >= MAX_FAILURES) {
        this.#failures = 0;
        this.#lockedUntil = Math.max(now, Date.now()) + LOCKOUT_MS;
      }
      audit(this.ctx.db, "dashboard", "dashboard.login_failed", "session", null);
      throw new PdError("bad_password", "That password isn't right.", { field: "password" });
    }
    this.#failures = 0;
    return hash;
  }

  valid(token: string | undefined, now = Date.now()): boolean {
    if (!token) return false;
    const s = this.#sessions.get(token);
    if (!s) return false;
    if (
      s.expires < now ||
      s.hash !== getSetting<string>(this.ctx.db, HASH_KEY) ||
      (s.passkeyId !== undefined && !hasPasskey(this.ctx, s.passkeyId))
    ) {
      this.#sessions.delete(token);
      return false;
    }
    return true;
  }

  logout(token: string | undefined) {
    if (token) this.#sessions.delete(token);
  }
}
