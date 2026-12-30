import type { InboxSummary } from "./api";
import { IMAPS, type MailProviderInfo, SMTPS, sameHost } from "./mail-providers";

/** A new inbox sends unless someone says otherwise: without it, no letters go out. */
export const sendsAtStart = (saved: InboxSummary | null) => !saved || Boolean(saved.send);

/** The inbox form as it's typed: ports are text until they're sent. */
export type InboxForm = {
  host: string;
  port: string;
  user: string;
  password: string;
  secure: boolean;
  sends: boolean;
  sendHost: string;
  sendPort: string;
  sendSecure: boolean;
};

const ANOTHER = {
  imap: { host: "", port: IMAPS, secure: true },
  smtp: { host: "", port: SMTPS, secure: true },
};

/** What the form starts with: what's saved, else the picked provider's servers. */
export function startingForm(
  provider: MailProviderInfo | undefined,
  saved: InboxSummary | null,
  address: string,
): InboxForm {
  const { imap, smtp } = provider ?? ANOTHER;
  const read = saved ?? imap;
  const send = saved?.send ?? smtp;
  return {
    host: read.host,
    port: String(read.port),
    secure: read.secure,
    user: saved?.user ?? address,
    password: "",
    sends: sendsAtStart(saved),
    sendHost: send.host,
    sendPort: String(send.port),
    sendSecure: send.secure,
  };
}

/** The saved inbox, when it has a password (one signed in on Microsoft's or Google's page has none). */
export const withPassword = (saved: InboxSummary | null) => (saved && !saved.signedInWith ? saved : null);

/** Whether a saved password has to be typed again: it's kept only for the same servers and user (the server checks too). */
export const needsPasswordAgain = (form: InboxForm, kept: InboxSummary) =>
  !sameHost(form.host, kept.host) ||
  form.user.trim() !== kept.user ||
  // Turning sending off sends the password nowhere new.
  (form.sends && !sameHost(form.sendHost, kept.send?.host ?? ""));
