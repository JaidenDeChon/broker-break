import { PdError } from "./errors";

/**
 * Why a mailbox couldn't be read, or a letter couldn't be sent, as a stable
 * code and a plain sentence. Mail servers often put the address, or part of
 * the letter, in their answers, so their own words only pick the sentence and
 * are never kept or shown.
 */

export const MAIL_FAILURE_CODES = [
  "bad_password",
  "needs_sign_in",
  "server_unreachable",
  "certificate",
  "rate_limited",
  "sending_refused",
  "no_address_made",
  "other",
] as const;
export type MailFailureCode = (typeof MAIL_FAILURE_CODES)[number];

export interface MailFailure {
  code: MailFailureCode;
  message: string;
  /** Whether trying again later may work with nothing changed by the person. */
  retry: boolean;
  /** The company's own address is wrong, so the inbox is fine and other letters can go. */
  badAddress?: boolean;
}

const DEFAULTS: Record<MailFailureCode, Omit<MailFailure, "code">> = {
  bad_password: {
    message:
      "The mail server didn't accept the user name or password. Most providers want an app password here, not your normal one.",
    retry: false,
  },
  needs_sign_in: { message: "Your mail provider asks you to sign in again.", retry: false },
  server_unreachable: {
    message:
      "The mail server didn't answer. Broker Break tries again by itself. If it keeps up, check the server's name and port.",
    retry: true,
  },
  certificate: {
    message:
      "The mail server's certificate couldn't be verified. For Proton Mail Bridge or your own server, save its certificate with this inbox.",
    retry: false,
  },
  rate_limited: {
    message: "The mail server asked to slow down. Broker Break waits and tries again by itself.",
    retry: true,
  },
  sending_refused: { message: "The mail server refused to send this email.", retry: false },
  no_address_made: { message: "The address this company gets couldn't be made.", retry: true },
  other: { message: "Something went wrong with the mail server. Broker Break tries again by itself.", retry: true },
};

export const failure = (code: MailFailureCode, over: Partial<Omit<MailFailure, "code">> = {}): MailFailure => ({
  code,
  ...DEFAULTS[code],
  ...over,
});

/** A failure the app already knows the reason for, such as a sign-in that was revoked. */
export class MailProblem extends PdError {
  constructor(readonly failure: MailFailure) {
    super(failure.code, failure.message);
    this.name = "MailProblem";
  }
}

/** What imapflow, nodemailer and Node put on their errors. */
interface MailError {
  code?: unknown;
  /** nodemailer: the socket's own code, when it put its general one in `code`. */
  originalCode?: unknown;
  message?: unknown;
  /** nodemailer: the SMTP reply, its number, and the command it answered. */
  response?: unknown;
  responseCode?: unknown;
  command?: unknown;
  /** imapflow: the server refused the login, with its response code, or the answer to a token. */
  authenticationFailed?: unknown;
  serverResponseCode?: unknown;
  oauthError?: unknown;
}

const CERTIFICATE =
  /^(CERT_|ERR_TLS_CERT|DEPTH_ZERO_|SELF_SIGNED_|UNABLE_TO_(GET|VERIFY)_|HOSTNAME_MISMATCH|INVALID_CA)/;
const CERTIFICATE_WORDS = /certificate|self[- ]signed|altname/i;
const UNREACHABLE = new Set([
  // Node
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "EPIPE",
  // imapflow
  "NoConnection",
  "EConnectionClosed",
  "ClosedAfterConnectText",
  "ClosedAfterConnectTLS",
  "CONNECT_TIMEOUT",
  "GREETING_TIMEOUT",
  "UPGRADE_TIMEOUT",
  "ETIMEOUT",
  // nodemailer
  "ECONNECTION",
  "ESOCKET",
  "EDNS",
  "ETLS",
]);
/** IMAP response codes (RFC 5530) that say "later", not "wrong password". */
const IMAP_LATER = new Set(["UNAVAILABLE", "LIMIT", "INUSE", "OVERQUOTA"]);
const LIMIT_WORDS = /limit|quota|\brate\b|too many|exceed|try again later|temporar|throttl|slow down/i;
/** RFC 3463: the company's mailbox is full. Servers also use it for the sender's own quota, which the words tell apart. */
const MAILBOX_FULL = /\b[45]\.2\.2\b/;
const OWN_QUOTA = /submission|sending|\brate\b/i;
const NO_SUCH_ADDRESS = /\b5\.1\.[1-3]\b|no such user|user unknown|does(n't| not) exist/i;
const SENDING_OFF = /SmtpClientAuthentication is disabled/i;
/** Microsoft's answer to any password, right or wrong. */
const PASSWORDS_OFF = /basic authentication is disabled/i;

/** Why a company's address couldn't be made (mail-aliases.ts), and whether trying again later may work by itself. */
const NO_ADDRESS_RETRY = {
  alias_failed: true,
  alias_key_refused: false,
  alias_wrong_inbox: false,
  autopilot_off: false,
};
export type NoAddressCode = keyof typeof NO_ADDRESS_RETRY;
const isNoAddress = (code: string): code is NoAddressCode => Object.hasOwn(NO_ADDRESS_RETRY, code);

const text = (v: unknown) => (typeof v === "string" ? v : "");
const isTemporary = (reply: number) => reply >= 400 && reply < 500;

/** For a mailbox set up with a password at a provider that stopped taking them. */
export const passwordsOff = failure("needs_sign_in", {
  message: "Microsoft no longer takes passwords for this inbox. Sign in with Microsoft instead.",
});

function sendingFailure(reply: number, said: string): MailFailure {
  if (MAILBOX_FULL.test(said) && !OWN_QUOTA.test(said)) {
    return failure("sending_refused", { message: "The mailbox it was going to is full.", retry: true });
  }
  if (NO_SUCH_ADDRESS.test(said)) {
    return failure("sending_refused", { message: "The address it was going to doesn't take mail.", badAddress: true });
  }
  return isTemporary(reply) || LIMIT_WORDS.test(said) ? failure("rate_limited") : failure("sending_refused");
}

function smtpLoginFailure(e: MailError, reply: number, said: string): MailFailure {
  if (SENDING_OFF.test(said)) {
    return failure("sending_refused", {
      message:
        "Your mail provider doesn't let this account send from other apps. New Outlook accounts often start this way. Reading still works.",
    });
  }
  if (PASSWORDS_OFF.test(said)) return passwordsOff;
  if (isTemporary(reply) || LIMIT_WORDS.test(said)) return failure("rate_limited");
  return failure(/XOAUTH2|OAUTHBEARER/.test(text(e.command)) ? "needs_sign_in" : "bad_password");
}

/**
 * What went wrong, for reading and for sending alike. A connection that broke
 * while a letter was going out also reads as server_unreachable: `retry` says
 * the server may answer later, not that the letter certainly didn't arrive.
 */
export function mailFailure(e: unknown): MailFailure {
  if (e instanceof MailProblem) return e.failure;
  // The household's own client ID is missing: only signing in again, with one saved, helps.
  if (e instanceof PdError && e.code === "oauth_client_missing")
    return failure("needs_sign_in", { message: e.message });
  // The address made for the company: its own reason, which names nobody.
  if (e instanceof PdError && isNoAddress(e.code))
    return failure("no_address_made", { message: e.message, retry: NO_ADDRESS_RETRY[e.code] });
  const err = (typeof e === "object" && e !== null ? e : {}) as MailError;
  const said = `${text(err.message)} ${text(err.response)}`;
  const codes = [text(err.originalCode), text(err.code)];
  const reply = typeof err.responseCode === "number" ? err.responseCode : 0;

  if (codes.some((c) => CERTIFICATE.test(c))) return failure("certificate");
  if (err.authenticationFailed === true) {
    if (IMAP_LATER.has(text(err.serverResponseCode)) || LIMIT_WORDS.test(said)) return failure("rate_limited");
    return failure(err.oauthError ? "needs_sign_in" : "bad_password");
  }
  if (codes.includes("ETHROTTLE")) return failure("rate_limited");
  if (codes.includes("EAUTH")) return smtpLoginFailure(err, reply, said);
  if (codes.includes("EENVELOPE") || codes.includes("EMESSAGE")) return sendingFailure(reply, said);
  if (codes.some((c) => UNREACHABLE.has(c))) {
    // nodemailer reports a refused certificate under its general socket code; only then do the words count.
    return failure(CERTIFICATE_WORDS.test(said) ? "certificate" : "server_unreachable");
  }
  return failure("other");
}
