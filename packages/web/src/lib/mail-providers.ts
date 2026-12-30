/** Where mail is read and sent for each common provider, and how someone gets an app password there. */

export type MailServer = { host: string; port: number; secure: boolean };
export type SignInProvider = "microsoft" | "google";
export const SIGN_IN_NAMES: Record<SignInProvider, string> = { microsoft: "Microsoft", google: "Google" };

export interface MailProviderInfo {
  id: string;
  name: string;
  /** What its addresses end in. */
  domains: readonly string[];
  imap: MailServer;
  smtp: MailServer;
  /** What the password field wants, and where it's made. */
  password?: { label: string; how: string; link?: { label: string; href: string } };
  /** Signs in on the provider's own page: the only way, or another one next to a password. */
  signIn?: { provider: SignInProvider; only?: boolean };
  /** Its server has a certificate no public authority vouches for, so it's saved with the inbox. */
  ownCertificate?: boolean;
}

/** Ports that are encrypted from the start, for reading and for sending. */
export const IMAPS = 993;
export const SMTPS = 465;
export const SUBMISSION = 587;
/** Reading mail over a connection that turns encrypted (STARTTLS). */
export const IMAP_STARTTLS = 143;
/** Proton Mail Bridge's own ports, unless changed there. */
const BRIDGE_IMAP = 1143;
const BRIDGE_SMTP = 1025;
/** How the container reaches a program on the computer it runs on. */
const THIS_COMPUTER = "host.docker.internal";

export const MAIL_PROVIDERS: readonly MailProviderInfo[] = [
  {
    id: "gmail",
    name: "Gmail",
    domains: ["gmail.com", "googlemail.com"],
    imap: { host: "imap.gmail.com", port: IMAPS, secure: true },
    smtp: { host: "smtp.gmail.com", port: SMTPS, secure: true },
    password: {
      label: "App password",
      how: "Google wants a 16-letter app password here, not the account's own. It needs 2-Step Verification turned on.",
      link: { label: "Make one on Google's page", href: "https://myaccount.google.com/apppasswords" },
    },
    signIn: { provider: "google" },
  },
  {
    id: "outlook",
    name: "Outlook",
    domains: ["outlook.com", "hotmail.com", "live.com", "msn.com"],
    imap: { host: "outlook.office365.com", port: IMAPS, secure: true },
    smtp: { host: "smtp-mail.outlook.com", port: SUBMISSION, secure: false },
    // Microsoft takes no passwords for mail programs anymore.
    signIn: { provider: "microsoft", only: true },
  },
  {
    id: "icloud",
    name: "iCloud",
    domains: ["icloud.com", "me.com", "mac.com"],
    imap: { host: "imap.mail.me.com", port: IMAPS, secure: true },
    smtp: { host: "smtp.mail.me.com", port: SUBMISSION, secure: false },
    password: {
      label: "App-specific password",
      how: "Apple wants an app-specific password here, from Sign-In and Security on its account page.",
      link: { label: "Make one on Apple's page", href: "https://account.apple.com/account/manage" },
    },
  },
  {
    id: "fastmail",
    name: "Fastmail",
    domains: ["fastmail.com", "fastmail.fm"],
    imap: { host: "imap.fastmail.com", port: IMAPS, secure: true },
    smtp: { host: "smtp.fastmail.com", port: SMTPS, secure: true },
    password: {
      label: "App password",
      how: "Fastmail wants an app password here, with access to mail.",
      link: { label: "Make one on Fastmail's page", href: "https://app.fastmail.com/settings/security/tokens/new" },
    },
  },
  {
    id: "proton",
    name: "Proton Mail",
    domains: ["proton.me", "protonmail.com", "pm.me"],
    imap: { host: THIS_COMPUTER, port: BRIDGE_IMAP, secure: false },
    smtp: { host: THIS_COMPUTER, port: BRIDGE_SMTP, secure: false },
    password: {
      label: "Bridge password",
      how: "Proton needs its Bridge app running on this computer. The password is the one Bridge shows for the mailbox, not the account's own.",
      link: { label: "Get Proton Mail Bridge", href: "https://proton.me/mail/bridge" },
    },
    ownCertificate: true,
  },
];

export const sameHost = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** The provider an IMAP server belongs to, when it's a common one. */
export const providerOf = (imapHost: string) => MAIL_PROVIDERS.find((p) => sameHost(p.imap.host, imapHost));

/** "Gmail" for imap.gmail.com, or the server's own name for one that isn't common. */
export const providerName = (imapHost: string) => providerOf(imapHost)?.name ?? imapHost;

/** The provider an address is with, so its button starts picked. */
export function providerOfAddress(address: string): MailProviderInfo | undefined {
  const domain = address.split("@")[1]?.trim().toLowerCase() ?? "";
  return MAIL_PROVIDERS.find((p) => p.domains.includes(domain));
}
