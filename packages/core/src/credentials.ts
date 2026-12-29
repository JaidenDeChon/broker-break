import { audit, requirePerson } from "./audit";
import type { Context } from "./context";
import { PdError } from "./errors";
import { readSecret } from "./secrets";
import { deleteSetting, getSetting, setSetting } from "./settings";

/**
 * Credentials for the optional services: the Discord bot token, the Twilio
 * account, the Have I Been Pwned key, and the household's own app registrations
 * for signing in to mail (see mail-oauth.ts). Each comes from the environment or
 * its Compose secret file (how the installer and pd set them up), else from
 * what was pasted into the dashboard, which is sealed in the vault. The
 * dashboard never gets a value back, only where it came from.
 */

export const CREDENTIALS = {
  discord_token: { env: "DISCORD_BOT_TOKEN", fileVar: "PD_DISCORD_TOKEN_FILE" },
  twilio: { fileVar: "PD_TWILIO_FILE" },
  hibp_key: { env: "HIBP_API_KEY", fileVar: "PD_HIBP_KEY_FILE" },
  /** A client ID, or client-id:tenant for a work or school account. */
  microsoft_mail: { env: "MICROSOFT_MAIL_CLIENT", fileVar: "PD_MICROSOFT_MAIL_FILE" },
  /** client-id:client-secret. */
  google_mail: { env: "GOOGLE_MAIL_CLIENT", fileVar: "PD_GOOGLE_MAIL_FILE" },
} as const;

export type CredentialName = keyof typeof CREDENTIALS;
/** Where a credential came from: set up outside the dashboard, pasted into it, or nowhere yet. */
export type CredentialSource = "environment" | "dashboard" | null;

const settingKey = (name: CredentialName) => `credential.${name}`;
const sealContext = (name: CredentialName) => `credential.${name}`;

/** Twilio also takes the SID and token as two variables. */
function fromEnvironment(name: CredentialName, env: Record<string, string | undefined>): string {
  if (name === "twilio" && env.TWILIO_ACCOUNT_SID?.trim() && env.TWILIO_AUTH_TOKEN?.trim()) {
    return `${env.TWILIO_ACCOUNT_SID.trim()}:${env.TWILIO_AUTH_TOKEN.trim()}`;
  }
  return readSecret(name, CREDENTIALS[name], env);
}

/** The credential's value, or "" when there's none. Without a context only the environment is read. */
export function readCredential(
  ctx: Context | undefined,
  name: CredentialName,
  env: Record<string, string | undefined> = process.env,
): string {
  const outside = fromEnvironment(name, env);
  if (outside || !ctx) return outside;
  const sealed = getSetting<string>(ctx.db, settingKey(name));
  return sealed ? ctx.vault.open(sealed, sealContext(name)) : "";
}

/** Where the credential comes from, without decrypting it (screens ask often). */
export function credentialSource(
  ctx: Context,
  name: CredentialName,
  env: Record<string, string | undefined> = process.env,
): CredentialSource {
  if (fromEnvironment(name, env)) return "environment";
  return getSetting(ctx.db, settingKey(name)) ? "dashboard" : null;
}

/** What's wrong with a pasted credential, and which part of it (the dashboard's field), or null when it looks right. */
type Problem = { message: string; field: string } | null;
const CHECKS: Record<CredentialName, (v: string) => Problem> = {
  // Bot tokens are three dot-separated base64url parts.
  discord_token: (v) =>
    /^[\w-]{20,}\.[\w-]{4,}\.[\w-]{20,}$/.test(v)
      ? null
      : { message: "That doesn't look like a bot token.", field: "token" },
  twilio: (v) => {
    const [sid, token, extra] = v.split(":");
    if (extra !== undefined || !sid || !token) {
      return { message: "Enter the account SID and the auth token.", field: sid ? "token" : "sid" };
    }
    if (!/^AC[0-9a-f]{32}$/.test(sid)) {
      return { message: "The account SID is AC followed by 32 letters and digits.", field: "sid" };
    }
    return /^[0-9a-f]{32}$/.test(token)
      ? null
      : { message: "The auth token is 32 letters and digits.", field: "token" };
  },
  hibp_key: (v) =>
    /^[0-9a-f]{32}$/i.test(v) ? null : { message: "A Have I Been Pwned key is 32 letters and digits.", field: "key" },
  microsoft_mail: (v) => {
    const [clientId = "", tenant, extra] = v.split(":");
    if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(clientId)) {
      return {
        message: "The client ID is the long one Microsoft shows with four dashes in it.",
        field: "clientId",
      };
    }
    // The tenant becomes part of a web address.
    return extra === undefined && (tenant === undefined || /^[a-z0-9-]+(\.[a-z0-9-]+)*$/i.test(tenant))
      ? null
      : { message: "The tenant is an ID or a domain, like example.com.", field: "tenant" };
  },
  google_mail: (v) => {
    const [clientId = "", secret, extra] = v.split(":");
    if (!/^[\w-]+\.apps\.googleusercontent\.com$/.test(clientId)) {
      return { message: 'The client ID ends in ".apps.googleusercontent.com".', field: "clientId" };
    }
    return extra === undefined && secret && /^[\w-]+$/.test(secret)
      ? null
      : { message: "Enter the client secret Google shows with the client ID.", field: "clientSecret" };
  },
};

/** Saves a credential pasted into the dashboard. Only a person may: it decides where messages go. */
export function saveCredential(ctx: Context, name: CredentialName, value: string) {
  requirePerson(ctx.actor, `set the ${name} credential`);
  const v = value.trim();
  const problem = CHECKS[name](v);
  if (problem) throw new PdError("invalid_credential", problem.message, { field: problem.field });
  setSetting(ctx.db, settingKey(name), ctx.vault.seal(v, sealContext(name)));
  audit(ctx.db, ctx.actor, "credential.set", "settings", settingKey(name));
  return { name, source: credentialSource(ctx, name) };
}

export function forgetCredential(ctx: Context, name: CredentialName) {
  requirePerson(ctx.actor, `remove the ${name} credential`);
  deleteSetting(ctx.db, settingKey(name));
  audit(ctx.db, ctx.actor, "credential.remove", "settings", settingKey(name));
  return { name, source: credentialSource(ctx, name) };
}

export function parseCredentialName(name: string): CredentialName {
  if (!(name in CREDENTIALS)) throw new PdError("unknown_credential", `"${name}" isn't a credential.`);
  return name as CredentialName;
}
