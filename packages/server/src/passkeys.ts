import { audit, type Context, getSetting, PdError, setSetting } from "@broker-break/core";
import {
  type AuthenticationResponseJSON,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";

/**
 * Passkeys (WebAuthn) for the dashboard, added once the password exists and
 * kept beside it: the password always still works. A passkey is a public key,
 * not a personal value, so the list lives in one setting. Sign-in asks for
 * user verification (a fingerprint, face or device PIN), so a passkey stands
 * in for the password rather than weakening it.
 *
 * The relying party is the name the dashboard was opened at (localhost by
 * default). Browsers don't allow an IP address there, so 127.0.0.1 can't use
 * passkeys, and a passkey made at one name only works at that name.
 */

const PASSKEYS_KEY = "dashboard.passkeys";
const USER_ID_KEY = "dashboard.webauthn_user_id";
const CHALLENGE_MS = 5 * 60_000;
/** Sign-in challenges are asked for without a session, so only so many are kept. */
const MAX_LOGIN_CHALLENGES = 50;
const MAX_PASSKEYS = 20;
export const MAX_NAME = 60;
const IP_HOST = /^(\d{1,3}(\.\d{1,3}){3}|\[.*\])$/;

export interface StoredPasskey {
  id: string;
  /** COSE public key, base64url. */
  publicKey: string;
  counter: number;
  transports?: string[];
  name: string;
  /** The host name it was made at, and the only one it works at. */
  rpId: string;
  createdAt: string;
  lastUsedAt: string | null;
}

/** What the dashboard shows about a passkey. */
export type PasskeyInfo = Pick<StoredPasskey, "id" | "name" | "rpId" | "createdAt" | "lastUsedAt">;

const stored = (ctx: Context) => getSetting<StoredPasskey[]>(ctx.db, PASSKEYS_KEY) ?? [];
const save = (ctx: Context, list: StoredPasskey[]) => setSetting(ctx.db, PASSKEYS_KEY, list);

const toInfo = ({ id, name, rpId, createdAt, lastUsedAt }: StoredPasskey): PasskeyInfo => ({
  id,
  name,
  rpId,
  createdAt,
  lastUsedAt,
});

export const hasPasskey = (ctx: Context, id: string) => stored(ctx).some((p) => p.id === id);
/** Whether a passkey made at this host name exists: only those can sign in here. */
export const hasPasskeyAt = (ctx: Context, rpId: string) => stored(ctx).some((p) => p.rpId === rpId);
export const listPasskeys = (ctx: Context): PasskeyInfo[] => stored(ctx).map(toInfo);

/**
 * A new password removes every passkey: whoever knew the old one may have
 * added their own, and a password change is how a household takes the
 * dashboard back.
 */
export function clearPasskeys(ctx: Context, actor = ctx.actor) {
  if (!stored(ctx).length) return;
  save(ctx, []);
  audit(ctx.db, actor, "dashboard.passkeys_cleared", "settings", PASSKEYS_KEY);
}

/** Needs only a session, like everything else a signed-in browser can do. */
export function removePasskey(ctx: Context, id: string) {
  const list = stored(ctx);
  if (!list.some((p) => p.id === id)) throw new PdError("passkey_not_found", "That passkey isn't on this dashboard.");
  save(
    ctx,
    list.filter((p) => p.id !== id),
  );
  audit(ctx.db, ctx.actor, "dashboard.passkey_removed", "settings", PASSKEYS_KEY, { passkey: id });
}

/** The relying party: the page's origin, already checked against the dashboard's host names. */
export interface RelyingParty {
  origin: string;
  rpId: string;
}

/** Reads the relying party from a request's Origin header. */
export function relyingParty(origin: string | undefined): RelyingParty {
  const url = origin ? URL.parse(origin) : null;
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) {
    throw new PdError("passkey_origin", "Passkeys need the dashboard opened in a browser.");
  }
  if (IP_HOST.test(url.hostname)) {
    throw new PdError(
      "passkey_ip",
      `Passkeys don't work at an IP address. Open the dashboard at http://localhost:${url.port || "4321"} instead.`,
    );
  }
  return { origin: url.origin, rpId: url.hostname };
}

function userId(ctx: Context): Uint8Array<ArrayBuffer> {
  let id = getSetting<string>(ctx.db, USER_ID_KEY);
  if (!id) {
    id = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url");
    setSetting(ctx.db, USER_ID_KEY, id);
  }
  return new Uint8Array(Buffer.from(id, "base64url"));
}

interface Pending {
  challenge: string;
  expires: number;
  rp: RelyingParty;
}

/**
 * The two ceremonies. Challenges live in memory, are used once and expire
 * after five minutes. A registration challenge belongs to the session that
 * asked for it; a sign-in challenge belongs to nobody until it's answered.
 */
export class Passkeys {
  readonly #registering = new Map<string, Pending>();
  readonly #signingIn = new Map<string, Pending>();

  constructor(private readonly ctx: Context) {}

  /** Starts adding a passkey. The caller has already checked the password again. */
  async registrationOptions(
    session: string,
    rp: RelyingParty,
    now = Date.now(),
  ): Promise<PublicKeyCredentialCreationOptionsJSON> {
    const list = stored(this.ctx);
    if (list.length >= MAX_PASSKEYS) {
      throw new PdError("too_many_passkeys", `This dashboard already has ${MAX_PASSKEYS} passkeys. Remove one first.`);
    }
    for (const [s, p] of this.#registering) if (p.expires < now) this.#registering.delete(s);
    const options = await generateRegistrationOptions({
      rpName: "Broker Break",
      rpID: rp.rpId,
      userID: userId(this.ctx),
      userName: "Broker Break dashboard",
      attestationType: "none",
      // Only this name's passkeys clash: one made at another name can't sign in here anyway.
      excludeCredentials: list.filter((p) => p.rpId === rp.rpId).map(({ id, transports }) => ({ id, transports })),
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
      timeout: CHALLENGE_MS,
    });
    this.#registering.set(session, { challenge: options.challenge, expires: now + CHALLENGE_MS, rp });
    return options;
  }

  /** Finishes adding a passkey. */
  async register(
    session: string,
    rp: RelyingParty,
    name: string,
    response: RegistrationResponseJSON,
    now = Date.now(),
    /** Asked again after the check: a password reset meanwhile (which removes every passkey) ends it. */
    stillSignedIn: () => boolean = () => true,
  ): Promise<PasskeyInfo> {
    const pending = this.#registering.get(session);
    this.#registering.delete(session);
    if (!pending || pending.expires < now || pending.rp.origin !== rp.origin) {
      throw new PdError("passkey_expired", "That took too long. Try adding the passkey again.");
    }
    const result = await verifyRegistrationResponse({
      response,
      expectedChallenge: pending.challenge,
      expectedOrigin: rp.origin,
      expectedRPID: rp.rpId,
      requireUserVerification: true,
    }).catch(() => ({ verified: false as const }));
    if (!result.verified) throw new PdError("passkey_failed", "That passkey couldn't be checked. Try again.");
    if (!stillSignedIn()) throw new PdError("unauthorized", "The password was just changed. Sign in again.");
    const { credential } = result.registrationInfo;
    const passkey: StoredPasskey = {
      id: credential.id,
      publicKey: Buffer.from(credential.publicKey).toString("base64url"),
      counter: credential.counter,
      transports: credential.transports,
      name: name.trim().slice(0, MAX_NAME) || "Passkey",
      rpId: rp.rpId,
      createdAt: new Date(now).toISOString(),
      lastUsedAt: null,
    };
    // Read again after the await, so two adds at once both land.
    const list = stored(this.ctx);
    if (list.some((p) => p.id === passkey.id)) throw new PdError("passkey_exists", "That passkey is already added.");
    save(this.ctx, [...list, passkey]);
    audit(this.ctx.db, this.ctx.actor, "dashboard.passkey_added", "settings", PASSKEYS_KEY, { passkey: passkey.id });
    return toInfo(passkey);
  }

  /** Starts a passkey sign-in. Any passkey made at this name may answer. */
  async signInOptions(rp: RelyingParty, now = Date.now()): Promise<PublicKeyCredentialRequestOptionsJSON> {
    for (const [challenge, p] of this.#signingIn) if (p.expires < now) this.#signingIn.delete(challenge);
    while (this.#signingIn.size >= MAX_LOGIN_CHALLENGES) {
      this.#signingIn.delete(this.#signingIn.keys().next().value as string);
    }
    const options = await generateAuthenticationOptions({
      rpID: rp.rpId,
      userVerification: "required",
      timeout: CHALLENGE_MS,
    });
    this.#signingIn.set(options.challenge, { challenge: options.challenge, expires: now + CHALLENGE_MS, rp });
    return options;
  }

  /** Checks a passkey sign-in and answers the passkey's id. */
  async verifySignIn(rp: RelyingParty, response: AuthenticationResponseJSON, now = Date.now()): Promise<string> {
    const fail = (): never => {
      audit(this.ctx.db, "dashboard", "dashboard.login_failed", "session", null, { method: "passkey" });
      throw new PdError("passkey_failed", "That passkey didn't work here. Use the password instead.");
    };
    const passkey = stored(this.ctx).find((p) => p.id === response.id && p.rpId === rp.rpId);
    // A key this dashboard never saw isn't a guess at anything, so it isn't logged.
    if (!passkey) throw new PdError("passkey_failed", "That passkey didn't work here. Use the password instead.");
    const result = await verifyAuthenticationResponse({
      response,
      // The challenge is used up whether or not the rest checks out.
      expectedChallenge: (challenge) => {
        const pending = this.#signingIn.get(challenge);
        this.#signingIn.delete(challenge);
        return Boolean(pending && pending.expires >= now && pending.rp.origin === rp.origin);
      },
      expectedOrigin: rp.origin,
      expectedRPID: rp.rpId,
      credential: {
        id: passkey.id,
        publicKey: new Uint8Array(Buffer.from(passkey.publicKey, "base64url")),
        counter: passkey.counter,
        transports: passkey.transports,
      },
      requireUserVerification: true,
    }).catch(() => ({ verified: false, authenticationInfo: undefined }));
    if (!result.verified || !result.authenticationInfo) return fail();
    const { newCounter } = result.authenticationInfo;
    // Read again: it may have been removed, or used elsewhere, while this was checked.
    const list = stored(this.ctx);
    if (!list.some((p) => p.id === passkey.id)) return fail();
    save(
      this.ctx,
      list.map((p) =>
        p.id === passkey.id ? { ...p, counter: newCounter, lastUsedAt: new Date(now).toISOString() } : p,
      ),
    );
    return passkey.id;
  }
}
