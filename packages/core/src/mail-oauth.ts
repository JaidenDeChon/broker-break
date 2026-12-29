import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import { audit, requirePerson } from "./audit";
import type { Context } from "./context";
import { type CredentialName, credentialSource, readCredential } from "./credentials";
import { settings } from "./db/schema";
import { PdError } from "./errors";
import { failure, MailProblem, mailFailure, passwordsOff } from "./mail-failures";
import { getMailbox, getPerson, type MailAuth, type Mailbox, storeMailbox } from "./people";
import { getSetting, setSetting } from "./settings";

/**
 * Signing in to an opt-out inbox with Microsoft or Google instead of a
 * password. Adapted from f-ck_data_brokers (MIT), see THIRD_PARTY_NOTICES.md.
 *
 * Microsoft (Outlook.com, Hotmail, Live) takes no passwords for mail anymore.
 * The person gets a short code to type at microsoft.com (the device-code
 * flow), which works from any browser and needs no address Microsoft can call
 * back. One consent covers IMAP and SMTP, so reading and sending stay on the
 * same code as every other inbox. The script used Microsoft Graph instead; it
 * needs a separate token and a second way to read and send. Two things are up
 * to the account: IMAP has to be turned on once in Outlook's settings, and
 * Microsoft keeps SMTP off for some new accounts, which shows as
 * sending_refused while reading goes on.
 *
 * Google allows no Gmail access through its device flow, and a web client
 * can't come back to a local or tailnet address. So this is the desktop-app
 * flow with PKCE: Google sends the browser to 127.0.0.1 with a one-time code.
 * With the dashboard open on the computer it runs on, that's the dashboard,
 * and it's done. From anywhere else that page doesn't load, and the person
 * pastes its address into the dashboard. While the Google app is in "Testing",
 * Google ends every sign-in after 7 days, so it has to be "In production".
 *
 * The app ships no client ID. The household registers its own once and saves
 * it as a credential (microsoft_mail, google_mail). Tokens are sealed with the
 * mailbox and renewed as they run out. When a renewal is refused, that's a
 * mailbox problem the dashboard shows, and never stops anything else.
 */

export type MailProvider = "microsoft" | "google";

interface ProviderInfo {
  name: string;
  credential: CredentialName;
  imap: { host: string; port: number; secure: boolean };
  /** Its sending servers; the sign-in's token never goes to another. */
  sendHosts: string[];
}

const PERSONAL_SMTP = "smtp-mail.outlook.com";
const WORK_SMTP = "smtp.office365.com";
const IMAPS_PORT = 993;
const SUBMISSION_PORT = 587;
const SMTPS_PORT = 465;

export const MAIL_PROVIDERS: Record<MailProvider, ProviderInfo> = {
  microsoft: {
    name: "Microsoft",
    credential: "microsoft_mail",
    imap: { host: "outlook.office365.com", port: IMAPS_PORT, secure: true },
    sendHosts: [PERSONAL_SMTP, WORK_SMTP],
  },
  google: {
    name: "Google",
    credential: "google_mail",
    imap: { host: "imap.gmail.com", port: IMAPS_PORT, secure: true },
    sendHosts: ["smtp.gmail.com"],
  },
};

/** Personal Microsoft accounts. A client ID saved with a tenant is for a work or school one. */
const PERSONAL_TENANT = "consumers";
const MICROSOFT_LOGIN = "https://login.microsoftonline.com";
/** Where a person types the code, should Microsoft's answer name anywhere that isn't Microsoft. */
const MICROSOFT_CODE_PAGE = "https://www.microsoft.com/link";
const MICROSOFT_SCOPES =
  "openid email offline_access https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send";
const GOOGLE_AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
/** The one scope Google takes for IMAP and SMTP. */
const GOOGLE_MAIL_SCOPE = "https://mail.google.com/";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const REQUEST_TIMEOUT_MS = 30 * SECOND;
/** Renewed this long before it ends, so a token never runs out halfway through a check. */
const RENEW_BEFORE_MS = 5 * MINUTE;
/** When an answer doesn't say how long its token lasts. Both providers give about an hour. */
const DEFAULT_TOKEN_SECONDS = 3600;
const DEFAULT_CHECK_SECONDS = 5;
/** RFC 8628: wait this much longer after "slow_down". */
const SLOW_DOWN_SECONDS = 5;
/** Microsoft's codes last 15 minutes; Google's page gets as long. */
const MAX_SIGN_IN_MS = 15 * MINUTE;
const STATE_BYTES = 32;
/** 64 characters once encoded; PKCE wants 43 to 128. */
const VERIFIER_BYTES = 48;

export interface OAuthDeps {
  fetch?: typeof fetch;
  now?: Date;
}
export type MailLogin = { user: string; pass: string } | { user: string; accessToken: string };

type OAuthLogin = Extract<MailAuth, { type: "oauth" }>;
interface TokenReply {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  id_token?: string;
}

/* Talking to the providers --------------------------------------------------- */

const SIGN_IN_ENDED = new Set(["invalid_grant", "interaction_required", "consent_required", "login_required"]);
const CLIENT_REFUSED = new Set(["invalid_client", "unauthorized_client", "deleted_client", "disabled_client"]);
const TOO_MANY_REQUESTS = 429;
const SERVER_ERROR = 500;

/** The household's own app registration, or an error that says to save one. */
function clientFor(ctx: Context, provider: MailProvider) {
  const { name, credential } = MAIL_PROVIDERS[provider];
  const [id, second] = readCredential(ctx, credential).split(":");
  if (!id) {
    throw new PdError(
      "oauth_client_missing",
      `Save a ${name} client ID first. It comes from your own free app registration with ${name} and is needed once.`,
    );
  }
  return { id, second };
}

const microsoftUrl = (tenant: string | undefined, endpoint: "devicecode" | "token") =>
  `${MICROSOFT_LOGIN}/${encodeURIComponent(tenant || PERSONAL_TENANT)}/oauth2/v2.0/${endpoint}`;

/** Posts a form. Returns the answer, or its one-word error; the provider's longer text is dropped. */
async function post(url: string, fields: Record<string, string>, deps: OAuthDeps) {
  let status: number;
  let answer: Record<string, unknown>;
  try {
    const res = await (deps.fetch ?? fetch)(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields).toString(),
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    status = res.status;
    answer = ((await res.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  } catch {
    throw new MailProblem(failure("server_unreachable"));
  }
  if (status === TOO_MANY_REQUESTS) throw new MailProblem(failure("rate_limited"));
  if (status >= SERVER_ERROR) throw new MailProblem(failure("server_unreachable"));
  const error = typeof answer.error === "string" ? answer.error : status >= 400 ? "refused" : null;
  return { error, answer };
}

const clientRefused = (provider: MailProvider) => {
  const { name } = MAIL_PROVIDERS[provider];
  const hint =
    provider === "microsoft"
      ? 'Check the client ID, that the app is for personal accounts too, and that "Allow public client flows" is on.'
      : "Check the client ID and secret, and that the app's type is Desktop app.";
  return new MailProblem(failure("needs_sign_in", { message: `${name} doesn't accept the saved client ID. ${hint}` }));
};

function tokenFields(ctx: Context, provider: MailProvider, grant: Record<string, string>) {
  const client = clientFor(ctx, provider);
  return provider === "microsoft"
    ? { url: microsoftUrl(client.second, "token"), fields: { client_id: client.id, ...grant } }
    : { url: GOOGLE_TOKEN, fields: { client_id: client.id, client_secret: client.second ?? "", ...grant } };
}

const expiry = (reply: TokenReply, now: Date) =>
  new Date(now.getTime() + (Number(reply.expires_in) || DEFAULT_TOKEN_SECONDS) * SECOND).toISOString();

/* Using a sign-in ------------------------------------------------------------- */

/** Renewals under way, by person: the check and a letter at the same moment share one. */
const renewals = new Map<string, Promise<OAuthLogin>>();

/**
 * What the mail servers want for this mailbox: its password, or an access
 * token that works now. Throws a MailProblem when the provider wants the
 * person to sign in again (or can't be reached), never anything unexplained.
 */
export async function mailboxLogin(
  ctx: Context,
  personId: string,
  box: Mailbox,
  deps: OAuthDeps = {},
): Promise<MailLogin> {
  if (box.auth?.type !== "oauth") return { user: box.user, pass: box.password };
  // The caller's copy may be older than a renewal made since.
  const saved = getMailbox(ctx, personId);
  const auth = saved?.user === box.user && saved.auth?.type === "oauth" ? saved.auth : box.auth;
  const now = deps.now ?? new Date();
  const fresh = auth.accessToken && Date.parse(auth.expiresAt ?? "") - RENEW_BEFORE_MS > now.getTime();
  if (fresh) return { user: box.user, accessToken: auth.accessToken! };
  let renewal = renewals.get(personId);
  if (!renewal) {
    renewal = renew(ctx, personId, auth, now, deps).finally(() => renewals.delete(personId));
    renewals.set(personId, renewal);
  }
  return { user: box.user, accessToken: (await renewal).accessToken! };
}

async function renew(ctx: Context, personId: string, auth: OAuthLogin, now: Date, deps: OAuthDeps) {
  const { name } = MAIL_PROVIDERS[auth.provider];
  const { url, fields } = tokenFields(ctx, auth.provider, {
    grant_type: "refresh_token",
    refresh_token: auth.refreshToken,
  });
  const { error, answer } = await post(url, fields, deps);
  if (error && CLIENT_REFUSED.has(error)) throw clientRefused(auth.provider);
  const reply = answer as TokenReply;
  if (error || typeof reply.access_token !== "string") {
    if (error && SIGN_IN_ENDED.has(error)) {
      throw new MailProblem(failure("needs_sign_in", { message: `${name} asks you to sign in again.` }));
    }
    throw new MailProblem(failure("other", { message: `${name} didn't renew the sign-in. Broker Break tries again.` }));
  }
  const renewed: OAuthLogin = {
    ...auth,
    accessToken: reply.access_token,
    expiresAt: expiry(reply, now),
    // Microsoft hands out a new one each time; Google keeps the first.
    refreshToken: reply.refresh_token || auth.refreshToken,
  };
  // Saved only over the sign-in it came from: the person may have changed the inbox meanwhile.
  const box = getMailbox(ctx, personId);
  if (box?.auth?.type === "oauth" && box.auth.refreshToken === auth.refreshToken) {
    storeMailbox(ctx, personId, { ...box, auth: renewed });
  }
  return renewed;
}

/** The login of a mailbox read with getMailbox (or a plain password one), for whoever only has the mailbox. */
async function boxLogin(box: Mailbox): Promise<MailLogin> {
  if (box.auth?.type !== "oauth") return { user: box.user, pass: box.password };
  if (box.login) return box.login();
  throw new MailProblem(failure("needs_sign_in"));
}

/** `auth` for imapflow. */
export const imapAuth = boxLogin;

/** `auth` for nodemailer. */
export async function smtpAuth(
  box: Mailbox,
): Promise<{ user: string; pass: string } | { type: "OAuth2"; user: string; accessToken: string }> {
  const login = await boxLogin(box);
  return "accessToken" in login ? { type: "OAuth2", ...login } : login;
}

/**
 * A refused IMAP login, explained. The server's answer is the same for every
 * reason, but what was tried tells which it is.
 */
export function explainLogin(box: Mailbox, e: unknown): unknown {
  const reason = mailFailure(e);
  if (reason.code !== "bad_password" && reason.code !== "needs_sign_in") return e;
  if (box.auth?.type === "oauth") {
    // The token was just renewed or still good, so the account itself keeps the door shut.
    const message =
      box.auth.provider === "microsoft"
        ? "Microsoft accepted the sign-in but didn't open the inbox. In Outlook on the web, under Settings, Mail, Forwarding and IMAP, let devices and apps use IMAP. If it's already on, sign in again."
        : "Google didn't open the inbox with this sign-in. Sign in with Google again.";
    return new MailProblem(failure("needs_sign_in", { message }));
  }
  return box.host.toLowerCase() === MAIL_PROVIDERS.microsoft.imap.host ? new MailProblem(passwordsOff) : e;
}

/* Signing in ------------------------------------------------------------------- */

const SIGN_IN_KEY = "mail.sign_in";
const SIGN_IN_SEAL = "settings.mail_sign_in";

/** A sign-in under way, or how the last one ended. Sealed: it holds the codes that finish it. */
interface SignIn {
  provider: MailProvider;
  state: "waiting" | "done" | "failed";
  problem?: string;
  /** Whether letters may go out from this inbox. The person's choice, made when they started. */
  send: boolean;
  expiresAt: string;
  device?: { deviceCode: string; userCode: string; page: string; everySeconds: number; nextCheckAt: string };
  redirect?: { state: string; verifier: string; redirectUri: string; url: string };
}

/** What the dashboard shows while someone signs in. The codes that finish it stay here. */
export interface SignInView {
  state: "none" | SignIn["state"];
  provider?: MailProvider;
  /** Why it failed, in plain words. */
  problem?: string;
  expiresAt?: string;
  /** Microsoft: type this code on that page. */
  userCode?: string;
  page?: string;
  /** How often to ask whether it's done. */
  checkEverySeconds?: number;
  /** Google: open this address. If the page it ends on doesn't load, paste that page's address back. */
  url?: string;
}

function readSignIn(ctx: Context, personId: string): SignIn | undefined {
  const sealed = getSetting<string>(ctx.db, SIGN_IN_KEY, personId);
  return sealed ? (JSON.parse(ctx.vault.open(sealed, SIGN_IN_SEAL)) as SignIn) : undefined;
}
const saveSignIn = (ctx: Context, personId: string, s: SignIn) =>
  setSetting(ctx.db, SIGN_IN_KEY, ctx.vault.seal(JSON.stringify(s), SIGN_IN_SEAL), personId);

function viewOf(s: SignIn | undefined): SignInView {
  if (!s) return { state: "none" };
  if (s.state !== "waiting")
    return { state: s.state, provider: s.provider, ...(s.problem ? { problem: s.problem } : {}) };
  return {
    state: "waiting",
    provider: s.provider,
    expiresAt: s.expiresAt,
    checkEverySeconds: s.device?.everySeconds ?? DEFAULT_CHECK_SECONDS,
    ...(s.device ? { userCode: s.device.userCode, page: s.device.page } : {}),
    ...(s.redirect ? { url: s.redirect.url } : {}),
  };
}

/** Each provider, and whether its client ID is saved yet (never the ID itself). */
export const mailProviders = (ctx: Context) =>
  (Object.keys(MAIL_PROVIDERS) as MailProvider[]).map((id) => ({
    id,
    name: MAIL_PROVIDERS[id].name,
    credential: MAIL_PROVIDERS[id].credential,
    client: credentialSource(ctx, MAIL_PROVIDERS[id].credential),
  }));

/** Ends a sign-in, keeping how it went but none of its codes. */
function endSignIn(ctx: Context, personId: string, s: SignIn, problem?: string): SignInView {
  const { provider, send, expiresAt } = s;
  const ended: SignIn = {
    provider,
    send,
    expiresAt,
    state: problem ? "failed" : "done",
    ...(problem ? { problem } : {}),
  };
  saveSignIn(ctx, personId, ended);
  audit(ctx.db, ctx.actor, problem ? "person.mail_sign_in.failed" : "person.mail_sign_in.done", "person", personId, {
    provider,
  });
  return viewOf(ended);
}

/**
 * Starts signing a person's inbox in. `dashboardPort` is where the browser
 * reaches the dashboard on the computer it runs on, for Google's way back.
 * Starting again replaces a sign-in that wasn't finished.
 */
export async function startMailSignIn(
  ctx: Context,
  personId: string,
  input: { provider: MailProvider; send?: boolean; dashboardPort: number },
  deps: OAuthDeps = {},
): Promise<SignInView> {
  requirePerson(ctx.actor, "sign an inbox in");
  getPerson(ctx, personId, { reveal: false });
  const client = clientFor(ctx, input.provider);
  const now = deps.now ?? new Date();
  // Left out, sending stays as it is; it's never turned on by signing in alone.
  const send = input.send ?? Boolean(getMailbox(ctx, personId)?.send);
  const started: SignIn =
    input.provider === "microsoft"
      ? await startMicrosoft(client, send, now, deps)
      : startGoogle(client.id, send, now, input.dashboardPort);
  saveSignIn(ctx, personId, started);
  audit(ctx.db, ctx.actor, "person.mail_sign_in.start", "person", personId, { provider: input.provider });
  return viewOf(started);
}

async function startMicrosoft(
  client: { id: string; second?: string },
  send: boolean,
  now: Date,
  deps: OAuthDeps,
): Promise<SignIn> {
  const { error, answer } = await post(
    microsoftUrl(client.second, "devicecode"),
    { client_id: client.id, scope: MICROSOFT_SCOPES },
    deps,
  );
  const { device_code: deviceCode, user_code: userCode } = answer;
  if (error) throw clientRefused("microsoft");
  if (typeof deviceCode !== "string" || typeof userCode !== "string") {
    throw new PdError("sign_in_failed", "Microsoft didn't give a sign-in code. Try again in a minute.");
  }
  const everySeconds = Math.max(1, Number(answer.interval) || DEFAULT_CHECK_SECONDS);
  const lasts = Math.min(MAX_SIGN_IN_MS, Number(answer.expires_in) * SECOND || MAX_SIGN_IN_MS);
  return {
    provider: "microsoft",
    state: "waiting",
    send,
    expiresAt: new Date(now.getTime() + lasts).toISOString(),
    device: {
      deviceCode,
      userCode,
      page: codePage(answer.verification_uri),
      everySeconds,
      nextCheckAt: new Date(now.getTime() + everySeconds * SECOND).toISOString(),
    },
  };
}

function codePage(given: unknown) {
  const url = typeof given === "string" ? URL.parse(given) : null;
  return url?.protocol === "https:" && /(^|\.)(microsoft|live|microsoftonline)\.com$/.test(url.hostname)
    ? url.toString()
    : MICROSOFT_CODE_PAGE;
}

function startGoogle(clientId: string, send: boolean, now: Date, dashboardPort: number): SignIn {
  const state = randomBytes(STATE_BYTES).toString("base64url");
  const verifier = randomBytes(VERIFIER_BYTES).toString("base64url");
  // Google documents exactly this form for desktop apps: the number, any port, no path.
  const redirectUri = `http://127.0.0.1:${dashboardPort}`;
  const url = new URL(GOOGLE_AUTHORIZE);
  url.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: `openid email ${GOOGLE_MAIL_SCOPE}`,
    state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    // Both are needed for a refresh token, also when this account signed in before.
    access_type: "offline",
    prompt: "consent",
  }).toString();
  return {
    provider: "google",
    state: "waiting",
    send,
    expiresAt: new Date(now.getTime() + MAX_SIGN_IN_MS).toISOString(),
    redirect: { state, verifier, redirectUri, url: url.toString() },
  };
}

/** How a sign-in stands, without asking the provider. */
export function mailSignIn(ctx: Context, personId: string): SignInView {
  getPerson(ctx, personId, { reveal: false });
  return viewOf(readSignIn(ctx, personId));
}

/** Checks in progress, by person, so two screens never redeem one code twice. */
const checks = new Map<string, Promise<SignInView>>();

/** Whether the person is done signing in. Asks Microsoft no more often than it allows. */
export function checkMailSignIn(ctx: Context, personId: string, deps: OAuthDeps = {}): Promise<SignInView> {
  requirePerson(ctx.actor, "sign an inbox in");
  let check = checks.get(personId);
  if (!check) {
    check = checkOnce(ctx, personId, deps).finally(() => checks.delete(personId));
    checks.set(personId, check);
  }
  return check;
}

async function checkOnce(ctx: Context, personId: string, deps: OAuthDeps): Promise<SignInView> {
  getPerson(ctx, personId, { reveal: false });
  const s = readSignIn(ctx, personId);
  const now = deps.now ?? new Date();
  if (s?.state !== "waiting") return viewOf(s);
  if (Date.parse(s.expiresAt) <= now.getTime()) {
    return endSignIn(ctx, personId, s, "The sign-in ran out of time. Start it again.");
  }
  if (!s.device || Date.parse(s.device.nextCheckAt) > now.getTime()) return viewOf(s);

  const { device } = s;
  const { url, fields } = tokenFields(ctx, s.provider, {
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    device_code: device.deviceCode,
  });
  const { error, answer } = await post(url, fields, deps);
  const latest = readSignIn(ctx, personId);
  // Cancelled, or started over, while Microsoft answered.
  if (latest?.device?.deviceCode !== device.deviceCode) return viewOf(latest);
  if (error === "authorization_pending" || error === "slow_down") {
    const everySeconds = device.everySeconds + (error === "slow_down" ? SLOW_DOWN_SECONDS : 0);
    const nextCheckAt = new Date(now.getTime() + everySeconds * SECOND).toISOString();
    const waiting = { ...s, device: { ...device, everySeconds, nextCheckAt } };
    saveSignIn(ctx, personId, waiting);
    return viewOf(waiting);
  }
  return error ? endSignIn(ctx, personId, s, refusal(s.provider, error)) : finish(ctx, personId, s, answer, now);
}

function refusal(provider: MailProvider, error: string) {
  const { name } = MAIL_PROVIDERS[provider];
  if (error === "authorization_declined" || error === "access_denied") return `The sign-in was declined at ${name}.`;
  if (error === "expired_token" || error === "invalid_grant") return "The sign-in ran out of time. Start it again.";
  if (CLIENT_REFUSED.has(error)) return clientRefused(provider).message;
  return `${name} refused the sign-in. Start it again.`;
}

/**
 * Finishes a Google sign-in from the address its page ended on: the dashboard
 * passes the one it was opened with, or the person pastes it. The random
 * `state` in it, given only to the person who started, finds which sign-in
 * it belongs to. With `personId`, only that person's is looked at.
 */
export async function finishMailSignIn(
  ctx: Context,
  address: string,
  opts: { personId?: string } & OAuthDeps = {},
): Promise<SignInView & { personId: string }> {
  requirePerson(ctx.actor, "sign an inbox in");
  const query = URL.parse(address.trim())?.searchParams;
  const state = query?.get("state");
  if (!query || !state) {
    throw new PdError(
      "invalid_sign_in",
      "That isn't the address Google's page ended on. Copy all of it, from http to the end.",
      { field: "address" },
    );
  }
  const personId = signInWithState(ctx, state, opts.personId);
  const s = personId ? readSignIn(ctx, personId) : undefined;
  if (!personId || !s?.redirect) {
    throw new PdError("sign_in_not_waiting", "That sign-in is over or was started again. Start it once more.", {
      field: "address",
    });
  }
  const now = opts.now ?? new Date();
  const ended = (v: SignInView) => ({ ...v, personId });
  if (Date.parse(s.expiresAt) <= now.getTime()) {
    return ended(endSignIn(ctx, personId, s, "The sign-in ran out of time. Start it again."));
  }
  const code = query.get("code");
  if (!code) return ended(endSignIn(ctx, personId, s, refusal(s.provider, query.get("error") ?? "")));
  const { url, fields } = tokenFields(ctx, s.provider, {
    grant_type: "authorization_code",
    code,
    code_verifier: s.redirect.verifier,
    redirect_uri: s.redirect.redirectUri,
  });
  // The code works once, so the state does too: the same address opened again finds nothing waiting.
  saveSignIn(ctx, personId, { ...s, redirect: undefined });
  try {
    const { error, answer } = await post(url, fields, opts);
    return ended(
      error ? endSignIn(ctx, personId, s, refusal(s.provider, error)) : finish(ctx, personId, s, answer, now),
    );
  } catch (e) {
    return ended(endSignIn(ctx, personId, s, `${mailFailure(e).message} Start the sign-in again.`));
  }
}

function signInWithState(ctx: Context, state: string, only?: string): string | undefined {
  const given = Buffer.from(state);
  return ctx.db
    .select({ personId: settings.personId })
    .from(settings)
    .where(eq(settings.key, SIGN_IN_KEY))
    .all()
    .map((r) => r.personId)
    .filter((id) => !only || id === only)
    .find((id) => {
      const waiting = Buffer.from(readSignIn(ctx, id)?.redirect?.state ?? "");
      return waiting.length === given.length && timingSafeEqual(waiting, given);
    });
}

/** Stops a sign-in that's waiting. The inbox stays as it was. */
export function cancelMailSignIn(ctx: Context, personId: string): SignInView {
  requirePerson(ctx.actor, "stop a sign-in");
  const s = readSignIn(ctx, personId);
  return s?.state === "waiting" ? endSignIn(ctx, personId, s, "The sign-in was stopped.") : viewOf(s);
}

/** Which mailbox a token is for. The ID token came straight from the provider over TLS, so its signature isn't checked. */
function accountOf(reply: TokenReply): string | undefined {
  try {
    const claims = JSON.parse(Buffer.from((reply.id_token ?? "").split(".")[1] ?? "", "base64url").toString("utf8"));
    const address = claims.email ?? claims.preferred_username;
    return typeof address === "string" && address.includes("@") ? address.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

/** A person can untick mail access on the consent page; the sign-in then works, but the inbox wouldn't open. */
const mayReadMail = (provider: MailProvider, scope: string | undefined) =>
  !scope ||
  (provider === "google" ? scope.split(" ").includes(GOOGLE_MAIL_SCOPE) : /IMAP\.AccessAsUser\.All/i.test(scope));

function finish(ctx: Context, personId: string, s: SignIn, answer: TokenReply, now: Date): SignInView {
  const { name, imap } = MAIL_PROVIDERS[s.provider];
  const fail = (problem: string) => endSignIn(ctx, personId, s, problem);
  if (!answer.access_token || !answer.refresh_token)
    return fail(`${name} didn't complete the sign-in. Start it again.`);
  if (!mayReadMail(s.provider, answer.scope)) {
    return fail(`${name} says access to mail wasn't allowed. Start again and leave its box ticked.`);
  }
  const user = accountOf(answer);
  if (!user) return fail(`${name} didn't say which inbox this is. Start it again.`);
  const before = getMailbox(ctx, personId);
  storeMailbox(ctx, personId, {
    ...imap,
    user,
    password: "",
    send: s.send ? sendServer(ctx, s.provider) : null,
    auth: {
      type: "oauth",
      provider: s.provider,
      refreshToken: answer.refresh_token,
      accessToken: answer.access_token,
      expiresAt: expiry(answer, now),
    },
    ...(before?.certificate && before.host.toLowerCase() === imap.host ? { certificate: before.certificate } : {}),
  });
  return endSignIn(ctx, personId, s);
}

function sendServer(ctx: Context, provider: MailProvider) {
  if (provider === "google") return { host: "smtp.gmail.com", port: SMTPS_PORT, secure: true };
  // Personal and work accounts send through different servers.
  const tenant = clientFor(ctx, provider).second || PERSONAL_TENANT;
  return { host: tenant === PERSONAL_TENANT ? PERSONAL_SMTP : WORK_SMTP, port: SUBMISSION_PORT, secure: false };
}
