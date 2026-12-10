import { audit, type Context, checkRecoveryCode, getSetting, PdError, setSetting } from "@broker-break/core";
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
 * Hashes and saves a password. Hashing takes a moment, so `still` runs again
 * after it, synchronously with the write: a check that throws when the
 * password changed meanwhile (two first-run requests, or a reset racing a
 * change), so only one of them wins. Answers the new hash.
 */
async function writePassword(ctx: Context, password: string, still: () => void = () => {}): Promise<string> {
  checkStrength(password);
  still();
  const hash = await Bun.password.hash(password, { algorithm: "argon2id" });
  still();
  setSetting(ctx.db, HASH_KEY, hash);
  return hash;
}

/**
 * Sets or changes the password (pd dashboard password, for a forgotten one).
 * Sessions from the old password stop working, and passkeys are removed (see clearPasskeys).
 */
export async function setPassword(
  ctx: Context,
  password: string,
  opts: { actor?: string; from?: string; still?: () => void } = {},
): Promise<string> {
  const actor = opts.actor ?? ctx.actor;
  const hash = await writePassword(ctx, password, opts.still);
  clearPasskeys(ctx, actor);
  audit(ctx.db, actor, "dashboard.password", "settings", HASH_KEY, opts.from ? { from: opts.from } : undefined);
  return hash;
}

/** First run only, from the dashboard: refused once any password is set. */
export async function setFirstPassword(ctx: Context, password: string) {
  await writePassword(ctx, password, () => {
    if (hasPassword(ctx)) throw new PdError("already_set", "A password is already set.");
  });
  audit(ctx.db, ctx.actor, "dashboard.password", "settings", HASH_KEY);
}

/**
 * Changes the password from the dashboard, given the current one (checked
 * behind the same lockout as signing in). Other sessions end; answers the new
 * hash, for the caller to sign this browser in with. Passkeys stay unless
 * `removePasskeys` (someone else who learned the password may have added one).
 * Refused if the password changed meanwhile, so a `pd dashboard password`
 * reset isn't undone by an older session.
 */
export async function changePassword(
  ctx: Context,
  sessions: Sessions,
  current: string,
  next: string,
  removePasskeys = false,
): Promise<string> {
  const verified = await sessions.checkPassword(current).catch((e) => {
    throw e instanceof PdError && e.code === "bad_password" ? new PdError(e.code, e.message, { field: "current" }) : e;
  });
  const hash = await writePassword(ctx, next, () => {
    if (getSetting<string>(ctx.db, HASH_KEY) !== verified) {
      throw new PdError("password_changed", "The password was just changed somewhere else. Sign in again.");
    }
  });
  if (removePasskeys) clearPasskeys(ctx);
  // A person in the dashboard, like signing in.
  audit(ctx.db, "dashboard", "dashboard.password", "settings", HASH_KEY, { from: "dashboard", removePasskeys });
  return hash;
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

  constructor(
    private readonly ctx: Context,
    /** Tests: the pause after a wrong recovery code. */
    private readonly wrongCodeDelayMs = 1500,
  ) {}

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

  /**
   * A forgotten password, from the sign-in page: the install's recovery code
   * proves it's the household (it opens everything anyway). Sets the new one,
   * removes every passkey and so signs out every browser, like pd dashboard
   * password. Answers the new hash, for this browser to sign in with. One try
   * at a time, with a pause after a wrong code, as on the Unlock page.
   */
  resetPassword(recoveryCode: string, password: string): Promise<string> {
    const attempt = this.#queue.then(() => this.#reset(recoveryCode, password));
    this.#queue = attempt.catch(() => undefined);
    return attempt;
  }

  async #reset(recoveryCode: string, password: string): Promise<string> {
    try {
      checkRecoveryCode(recoveryCode, this.ctx.vault.id);
    } catch (e) {
      audit(this.ctx.db, "dashboard", "dashboard.password_reset_failed", "settings", HASH_KEY);
      await Bun.sleep(this.wrongCodeDelayMs);
      throw e instanceof PdError ? new PdError(e.code, e.message, { field: "recoveryCode" }) : e;
    }
    const before = getSetting<string>(this.ctx.db, HASH_KEY);
    return setPassword(this.ctx, password, {
      actor: "dashboard",
      from: "recovery_code",
      // Another reset that landed while this one hashed wins; this one says so.
      still: () => {
        if (getSetting<string>(this.ctx.db, HASH_KEY) !== before) {
          throw new PdError("password_changed", "The password was just changed somewhere else. Sign in again.");
        }
      },
    });
  }

  /** Signs in with a password hash just set by this browser (a change), without checking it again. */
  loginAfterChange(hash: string, now = Date.now()): string {
    return this.#issue(hash, now);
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
