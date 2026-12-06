import { audit, type Context, getSetting, PdError, setSetting } from "@broker-break/core";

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

export async function setPassword(ctx: Context, password: string) {
  if (password.length < 10) throw new PdError("weak_password", "Use at least 10 characters.");
  setSetting(ctx.db, HASH_KEY, await Bun.password.hash(password, { algorithm: "argon2id" }));
  audit(ctx.db, ctx.actor, "dashboard.password", "settings", HASH_KEY);
}

export class Sessions {
  readonly #sessions = new Map<string, number>();
  #failures = 0;
  #lockedUntil = 0;

  constructor(private readonly ctx: Context) {}

  async login(password: string, now = Date.now()): Promise<string> {
    if (now < this.#lockedUntil) throw new PdError("locked", "Too many tries. Wait a minute and try again.");
    const hash = getSetting<string>(this.ctx.db, HASH_KEY);
    if (!hash) throw new PdError("no_password", "Set a dashboard password first.");
    if (!(await Bun.password.verify(password, hash))) {
      if (++this.#failures >= MAX_FAILURES) {
        this.#failures = 0;
        this.#lockedUntil = now + LOCKOUT_MS;
      }
      audit(this.ctx.db, "dashboard", "dashboard.login_failed", "session", null);
      throw new PdError("bad_password", "That password isn't right.");
    }
    this.#failures = 0;
    const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    this.#sessions.set(token, now + SESSION_HOURS * 3_600_000);
    audit(this.ctx.db, "dashboard", "dashboard.login", "session", null);
    return token;
  }

  valid(token: string | undefined, now = Date.now()): boolean {
    if (!token) return false;
    const expires = this.#sessions.get(token);
    if (!expires) return false;
    if (expires < now) {
      this.#sessions.delete(token);
      return false;
    }
    return true;
  }

  logout(token: string | undefined) {
    if (token) this.#sessions.delete(token);
  }
}
