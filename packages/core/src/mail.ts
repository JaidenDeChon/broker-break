import { and, eq, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { ImapFlow } from "imapflow";
import { type ParsedMail, simpleParser } from "mailparser";
import { audit } from "./audit";
import type { Context } from "./context";
import { broker, emailConfirmation, removalRequest, task } from "./db/schema";
import { checkSince, keepReceived, recordMailCheck, type SpamCheck } from "./email-threads";
import { PdError } from "./errors";
import { caseLinks } from "./follow-ups";
import { newId } from "./ids";
import {
  type BrokerRow,
  entryOf,
  HOUR,
  identifiersFor,
  leaseCutoff,
  leaseExpiry,
  onDomain,
  RETRY_AFTER_HOURS,
  signedBy,
} from "./job-common";
import { mailTls } from "./mail-certificate";
import { mailFailure } from "./mail-failures";
import { explainLogin, imapAuth } from "./mail-oauth";
import { askToClickLink, fieldsFor, markSent } from "./optouts";
import { getMailbox, getOptOutEmail, hasMailbox, type Mailbox, peopleWithMailbox } from "./people";

/**
 * Email confirmations. Some brokers only act once a link they email is
 * clicked. `checkMail` reads each person's opt-out inbox and its spam folder
 * (nothing else there, and nothing in either is changed),
 * keeps the confirmation link, sealed, and a confirm job has an agent
 * open it in the browser. Brokers' emails are also kept, sealed, for the
 * Email page; the rest of the inbox never is. With no mailbox, or no email within a day or two,
 * the person gets a task to click it themselves.
 */

/** After this many failed attempts at a link, the person is asked to click it. */
export const MAX_CONFIRM_ERRORS = 3;
/** Without a link by then, the person is asked to click it themselves. */
export const CONFIRM_WAIT_HOURS = 48;
/** How far back to look before a request was sent, for clock skew between us and the mail server. */
const LOOKBACK_MS = HOUR;

export interface InboxMessage {
  /** The Message-ID header, or another value unique to this email. */
  id: string;
  from: string;
  /** Every address it was sent or delivered to, lower case, to find mail to an address only one site has. */
  to: string[];
  folder: "inbox" | "spam";
  /** When the mail server received it (not the sender-controlled Date header). */
  date: Date;
  subject?: string;
  html?: string;
  text?: string;
  /** Domains with a passing DKIM signature, from the receiving server's Authentication-Results. */
  dkimPass: string[];
  /** The Message-IDs it answers, so a reply finds its thread on the Email page. */
  inReplyTo?: string;
  references?: string[];
  /** The few headers that tell a person's answer from an automatic one or a delivery report. */
  headers?: Record<string, string>;
}

/** Domains with dkim=pass in Authentication-Results headers, like ["mail.spokeo.com"]. */
export function dkimPassDomains(authResults: string[]): string[] {
  const out: string[] = [];
  for (const header of authResults) {
    for (const m of header.matchAll(/dkim=pass[^;]*?header\.(?:d|i)=@?([a-z0-9.-]+)/gi)) out.push(m[1]!.toLowerCase());
  }
  return out;
}

/**
 * Reads messages received since a time. Tests pass their own; the default
 * speaks IMAP. `onSpam` hears how the spam folder went: that never fails a check.
 */
export type MailFetcher = (
  mailbox: Mailbox,
  since: Date,
  onSpam?: (outcome: SpamCheck) => void,
) => Promise<InboxMessage[]>;

export const imapFetcher: MailFetcher = async (mailbox, since, onSpam) => {
  const auth = await imapAuth(mailbox);
  const client = new ImapFlow({
    host: mailbox.host,
    port: mailbox.port,
    secure: mailbox.secure,
    // Never fall back to a plain-text login when the server doesn't offer STARTTLS.
    doSTARTTLS: !mailbox.secure,
    auth,
    ...mailTls(mailbox),
    logger: false,
    connectionTimeout: 30_000,
    greetingTimeout: 15_000,
    socketTimeout: 60_000,
  });
  // imapflow emits "error" on socket problems; without a listener that would crash the process.
  client.on("error", () => {});
  try {
    await client.connect();
  } catch (e) {
    throw explainLogin(mailbox, e);
  }
  try {
    return await readFolders(client, mailbox.host, since, onSpam);
  } finally {
    await client.logout().catch(() => {});
  }
};

/** What readFolders needs from an IMAP client; tests pass a small stand-in. */
export type ImapReader = Pick<ImapFlow, "getMailboxLock" | "search" | "list"> & {
  fetch(
    range: number[],
    query: { source: true; internalDate: true },
    opts: { uid: true },
  ): AsyncIterable<{ uid: number; source?: Buffer; internalDate?: Date | string }>;
};

const INBOX = "INBOX";
const JUNK_FLAG = "\\Junk";
/** What servers that don't flag their spam folder call it. */
const SPAM_NAMES = /^(spam|junk|junk e-?mail|junk mail|bulk|bulk mail)$/i;
/**
 * Spam is read this much further back, so a check it couldn't be opened for,
 * or a mail moved there later, isn't missed. Mail already kept isn't kept twice.
 */
const SPAM_LOOKBACK_MS = 72 * HOUR;

/** The inbox, then the spam folder. Sites' answers often land there, and the same rules decide what's kept. */
export async function readFolders(
  client: ImapReader,
  host: string,
  since: Date,
  onSpam: (outcome: SpamCheck) => void = () => {},
): Promise<InboxMessage[]> {
  const inbox = await readFolder(client, INBOX, "inbox", host, since);
  try {
    const folders = await client.list();
    // The server's own flag first. imapflow's specialUse also knows the usual names, in many languages.
    const spam =
      folders.find((f) => f.flags.has(JUNK_FLAG)) ??
      folders.find((f) => f.specialUse === JUNK_FLAG) ??
      folders.find((f) => SPAM_NAMES.test(f.name));
    if (!spam) {
      onSpam("missing");
      return inbox;
    }
    const found = await readFolder(client, spam.path, "spam", host, new Date(since.getTime() - SPAM_LOOKBACK_MS));
    onSpam("read");
    return [...inbox, ...found];
  } catch {
    onSpam("failed");
    return inbox;
  }
}

async function readFolder(
  client: ImapReader,
  path: string,
  folder: InboxMessage["folder"],
  host: string,
  since: Date,
): Promise<InboxMessage[]> {
  const out: InboxMessage[] = [];
  const lock = await client.getMailboxLock(path);
  try {
    const uids = (await client.search({ since }, { uid: true })) || [];
    if (!uids.length) return out;
    for await (const msg of client.fetch(uids, { source: true, internalDate: true }, { uid: true })) {
      if (!msg.source) continue;
      const mail = await simpleParser(msg.source);
      // Only the topmost one: the receiving server adds its own above the rest, and a sender can write others.
      const auth = mail.headerLines
        .filter((h) => h.key === "authentication-results")
        .slice(0, 1)
        .map((h) => h.line.replace(/\r?\n\s+/g, " "));
      out.push({
        id: mail.messageId ?? `${msg.uid}@${host}`,
        from: mail.from?.value[0]?.address ?? "",
        to: recipients(mail),
        folder,
        date: msg.internalDate ? new Date(msg.internalDate) : (mail.date ?? new Date(0)),
        subject: mail.subject,
        html: typeof mail.html === "string" ? mail.html : undefined,
        text: mail.text,
        dkimPass: dkimPassDomains(auth),
        inReplyTo: mail.inReplyTo,
        references: [mail.references ?? []].flat(),
        headers: telling(mail),
      });
    }
  } finally {
    lock.release();
  }
  return out;
}

const TELLING_HEADERS = new Set(["auto-submitted", "x-autoreply", "x-failed-recipients", "content-type"]);

const telling = (mail: ParsedMail) =>
  Object.fromEntries(
    mail.headerLines
      .filter((h) => TELLING_HEADERS.has(h.key))
      .map((h) => [h.key, h.line.slice(h.line.indexOf(":") + 1).trim()]),
  );

/** Where mail servers and SimpleLogin note the address a mail really arrived at, which To may not name. */
const DELIVERED_TO = new Set(["delivered-to", "x-original-to", "envelope-to", "x-simplelogin-envelope-to"]);

function recipients(mail: ParsedMail): string[] {
  const named = [mail.to ?? [], mail.cc ?? []].flat().flatMap((list) => list.value.map((v) => v.address ?? ""));
  const delivered = mail.headerLines
    .filter((h) => DELIVERED_TO.has(h.key))
    .map((h) => h.line.slice(h.line.indexOf(":") + 1).replace(/[<>\s]/g, ""));
  return [...new Set([...named, ...delivered].map((a) => a.toLowerCase()).filter((a) => a.includes("@")))];
}

const LINK_WORDS = /confirm|verif|opt-?out|remov|suppress|delete|activate|complete/i;
const NOT_THESE = /unsubscribe|log-?in|sign-?in|account|terms|privacy|help|support|faq|contact/i;

/**
 * Confirmation links in an email: https links on the broker's own domain
 * whose path or link text reads like a confirmation, best first. Links
 * elsewhere, or carrying another URL in their query (a redirect), are
 * ignored, so a crafted email can't send the agent off the broker's site.
 */
export function extractConfirmLinks(msg: Pick<InboxMessage, "html" | "text">, domain: string): string[] {
  const candidates: { href: string; label: string }[] = [
    ...[...(msg.html ?? "").matchAll(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)].map((m) => ({
      href: m[1]!,
      label: m[2]!.replace(/<[^>]+>/g, " "),
    })),
    ...[...(msg.text ?? "").matchAll(/https:\/\/[^\s<>"')\]]+/g)].map((m) => ({ href: m[0], label: "" })),
  ];
  const scored = new Map<string, number>();
  for (const c of candidates) {
    let u: URL;
    try {
      u = new URL(c.href.replace(/&amp;/g, "&"));
    } catch {
      continue;
    }
    if (u.protocol !== "https:" || !onDomain(u.hostname.toLowerCase(), domain)) continue;
    if (/https?(:|%3a)/i.test(u.search) || /%2f%2f|\/\//i.test(u.search)) continue;
    const words = `${decodeURIComponent(u.pathname)} ${c.label}`;
    const score = (LINK_WORDS.test(words) ? 2 : 0) - (NOT_THESE.test(u.pathname) ? 3 : 0);
    if (score > 0) scored.set(u.toString(), Math.max(score, scored.get(u.toString()) ?? 0));
  }
  return [...scored.entries()].sort((a, b) => b[1] - a[1]).map(([l]) => l);
}

/** Requests waiting on a confirmation email that has no link yet. */
function waitingForLink(ctx: Context) {
  const linked = new Set(
    ctx.db
      .select({ r: emailConfirmation.requestId })
      .from(emailConfirmation)
      .all()
      .map((r) => r.r),
  );
  return ctx.db
    .select({ request: removalRequest, broker })
    .from(removalRequest)
    .innerJoin(broker, eq(broker.slug, removalRequest.brokerSlug))
    .where(and(eq(removalRequest.result, "awaiting_confirmation"), isNotNull(removalRequest.submittedAt)))
    .all()
    .filter((r) => !linked.has(r.request.id));
}

const hasOpenTask = (ctx: Context, requestId: string) =>
  Boolean(
    ctx.db
      .select({ id: task.id })
      .from(task)
      .where(and(eq(task.requestId, requestId), isNull(task.doneAt)))
      .get(),
  );

/**
 * Checks each connected opt-out inbox: keeps the emails that belong on the
 * Email page (see email-threads.ts) and records confirmation links for
 * opt-outs waiting on one. Returns counts only. A mailbox that fails is
 * reported by person id, and why is kept for its page as a plain sentence,
 * never the server's own text (it can hold the address).
 */
export function checkMail(
  ctx: Context,
  now = new Date(),
  fetch: MailFetcher = imapFetcher,
  opts: { personId?: string } = {},
) {
  // One check at a time in this process ("Check now" during the scheduler's), so two can't record the same link.
  const run = checking.then(() => checkMailNow(ctx, now, fetch, opts));
  checking = run.catch(() => {});
  return run;
}
let checking: Promise<unknown> = Promise.resolve();

async function checkMailNow(ctx: Context, now: Date, fetch: MailFetcher, opts: { personId?: string }) {
  const waiting = waitingForLink(ctx);
  const byPerson = new Map<string, typeof waiting>();
  for (const w of waiting) byPerson.set(w.request.personId, [...(byPerson.get(w.request.personId) ?? []), w]);
  const result = { checked: 0, linksFound: 0, kept: 0, failed: [] as string[] };

  for (const personId of peopleWithMailbox(ctx)) {
    if (opts.personId && personId !== opts.personId) continue;
    const mailbox = getMailbox(ctx, personId);
    if (!mailbox) continue;
    const requests = byPerson.get(personId) ?? [];
    const since = new Date(
      Math.min(
        checkSince(ctx, personId, now).getTime(),
        ...requests.map((r) => Date.parse(r.request.submittedAt!) - LOOKBACK_MS),
      ),
    );
    let messages: InboxMessage[];
    let spam: SpamCheck | undefined;
    try {
      messages = await fetch(mailbox, since, (outcome) => {
        spam = outcome;
      });
    } catch (e) {
      result.failed.push(personId);
      recordMailCheck(ctx, personId, now, false, { problem: mailFailure(e) });
      continue;
    }
    result.checked++;
    recordMailCheck(ctx, personId, now, true, { spam });
    try {
      result.kept += keepReceived(ctx, personId, messages, now);
    } catch (e) {
      // Keeping mail for the Email page never stops confirmation links. The name only: the message can hold an address.
      console.error(`mail: couldn't keep emails for ${personId} (${(e as Error).name})`);
    }
    try {
      result.linksFound += caseLinks(ctx, personId, messages, now);
    } catch (e) {
      console.error(`mail: couldn't look for companies' links for ${personId} (${(e as Error).name})`);
    }
    // Oldest request first: with two listings on one broker, each email confirms one of them,
    // and an email that already gave a link (this run or an earlier one) is never used again.
    const used = new Set(
      ctx.db
        .select({ h: emailConfirmation.emailHash })
        .from(emailConfirmation)
        .all()
        .map((r) => r.h),
    );
    for (const r of requests.sort((a, b) => a.request.submittedAt!.localeCompare(b.request.submittedAt!))) {
      const sent = Date.parse(r.request.submittedAt!) - LOOKBACK_MS;
      for (const m of messages.sort((a, b) => a.date.getTime() - b.date.getTime())) {
        const key = ctx.vault.hash(m.id, `email:${personId}`);
        if (used.has(key) || m.date.getTime() < sent) continue;
        const fromDomain = m.from.split("@")[1]?.toLowerCase() ?? "";
        if (!onDomain(fromDomain, r.broker.domain) || !signedBy(m, r.broker.domain)) continue;
        const link = extractConfirmLinks(m, r.broker.domain)[0];
        if (!link) continue;
        used.add(key);
        const id = newId("cnf");
        ctx.db
          .insert(emailConfirmation)
          .values({
            id,
            requestId: r.request.id,
            linkSealed: ctx.vault.seal(link, "confirmation.link"),
            emailHash: key,
            foundAt: now.toISOString(),
          })
          .run();
        audit(ctx.db, ctx.actor, "mail.link", "email_confirmation", id, { broker: r.broker.slug });
        result.linksFound++;
        break;
      }
    }
  }
  return result;
}

/**
 * Asks the person to click the link when there's no mailbox, or no email
 * arrived within CONFIRM_WAIT_HOURS. Queued once per request.
 */
export function queueConfirmFallbacks(ctx: Context, now: Date) {
  const stamp = now.toISOString();
  for (const w of waitingForLink(ctx)) {
    const waited = now.getTime() - Date.parse(w.request.submittedAt!);
    if (hasMailbox(ctx, w.request.personId) && waited < CONFIRM_WAIT_HOURS * HOUR) continue;
    // Asked before (answered or not): don't ask again.
    if (ctx.db.select({ id: task.id }).from(task).where(eq(task.requestId, w.request.id)).get()) continue;
    ctx.db.transaction((tx) => askToClickLink(tx, w.request, w.broker.name, stamp));
  }
}

/* Confirm jobs -------------------------------------------------------------- */

export interface ConfirmJob {
  id: string;
  kind: "confirm";
  personId: string;
  issuedAt: string;
  leaseExpiresAt: string;
  broker: { slug: string; name: string; domain: string };
  /** The link from the confirmation email. Open it and finish whatever it asks. */
  link: string;
  /** When the link opens a second form that finishes the opt-out: only what that form may be given. */
  fields?: Record<string, string | string[]>;
  playbook: string;
  report: string;
}

export interface ConfirmCandidate {
  kind: "confirm";
  row: typeof emailConfirmation.$inferSelect;
  request: typeof removalRequest.$inferSelect;
  broker: BrokerRow;
}

export function dueConfirmations(ctx: Context, opts: { personId?: string }, now: Date): ConfirmCandidate[] {
  const retry = new Date(now.getTime() - RETRY_AFTER_HOURS * HOUR).toISOString();
  // Each attempt is a row; only a request's latest attempt counts.
  const latest = new Set(
    ctx.db
      .select({ n: sql<number>`max(rowid)` })
      .from(emailConfirmation)
      .groupBy(emailConfirmation.requestId)
      .all()
      .map((r) => r.n),
  );
  return ctx.db
    .select({ row: emailConfirmation, request: removalRequest, broker, n: sql<number>`${emailConfirmation}.rowid` })
    .from(emailConfirmation)
    .innerJoin(removalRequest, eq(removalRequest.id, emailConfirmation.requestId))
    .innerJoin(broker, eq(broker.slug, removalRequest.brokerSlug))
    .where(
      and(
        eq(removalRequest.result, "awaiting_confirmation"),
        opts.personId ? eq(removalRequest.personId, opts.personId) : undefined,
        or(
          isNull(emailConfirmation.issuedAt),
          and(isNull(emailConfirmation.finishedAt), lte(emailConfirmation.issuedAt, leaseCutoff(now))),
          and(eq(emailConfirmation.result, "error"), lte(emailConfirmation.finishedAt, retry)),
        ),
      ),
    )
    .all()
    .filter((c) => latest.has(c.n) && !hasOpenTask(ctx, c.request.id))
    .map(({ n: _n, ...c }) => ({ kind: "confirm" as const, ...c }));
}

export function issueConfirm(ctx: Context, c: ConfirmCandidate, now: Date): ConfirmJob {
  const stamp = now.toISOString();
  let id = c.row.id;
  ctx.db.transaction((tx) => {
    if (c.row.issuedAt) {
      // Handed out before: close that attempt so a late report from it is refused.
      if (!c.row.finishedAt) {
        tx.update(emailConfirmation)
          .set({ finishedAt: stamp, result: "superseded" })
          .where(eq(emailConfirmation.id, c.row.id))
          .run();
      }
      id = newId("cnf");
      tx.insert(emailConfirmation)
        .values({
          id,
          requestId: c.request.id,
          linkSealed: c.row.linkSealed,
          emailHash: c.row.emailHash,
          foundAt: c.row.foundAt,
        })
        .run();
    }
    const taken = tx
      .update(emailConfirmation)
      .set({ issuedAt: stamp, agent: ctx.actor })
      .where(and(eq(emailConfirmation.id, id), isNull(emailConfirmation.issuedAt)))
      .returning({ id: emailConfirmation.id })
      .all();
    if (!taken.length) throw new PdError("job_taken", "Another agent took this job; ask for the next one.");
    audit(tx, ctx.actor, "job.issue", "email_confirmation", id, {
      personId: c.request.personId,
      broker: c.broker.slug,
    });
  });
  const entry = entryOf(c.broker);
  const fields = entry.opt_out.confirm_form
    ? fieldsFor(
        identifiersFor(ctx, c.request.personId),
        entry.opt_out.needs.filter((n) => n !== "listing_url"),
        { optOutEmail: getOptOutEmail(ctx, c.request.personId) },
      )
    : undefined;
  return {
    id,
    kind: "confirm",
    personId: c.request.personId,
    issuedAt: stamp,
    leaseExpiresAt: leaseExpiry(now),
    broker: { slug: c.broker.slug, name: c.broker.name, domain: c.broker.domain },
    link: ctx.vault.open(c.row.linkSealed, "confirmation.link"),
    ...(fields ? { fields } : {}),
    playbook: "agents/skills/confirm-email.md",
    report: `pd report ${id} --result confirmed`,
  };
}

export const CONFIRM_REPORT_RESULTS = ["confirmed", "blocked", "expired", "error"] as const;
export interface ConfirmReport {
  result: (typeof CONFIRM_REPORT_RESULTS)[number];
}

export function reportConfirm(ctx: Context, jobId: string, report: ConfirmReport, now: Date) {
  const row = ctx.db.select().from(emailConfirmation).where(eq(emailConfirmation.id, jobId)).get();
  if (!row?.issuedAt) throw new PdError("unknown_job", `No job ${jobId}.`);
  if (row.result === "superseded") throw new PdError("lease_expired", `Job ${jobId} expired and was handed out again.`);
  if (row.finishedAt) throw new PdError("already_reported", `Job ${jobId} was already reported.`);
  if (!(CONFIRM_REPORT_RESULTS as readonly string[]).includes(report.result)) {
    throw new PdError("invalid_report", `result must be one of ${CONFIRM_REPORT_RESULTS.join(", ")}.`);
  }
  const req = ctx.db.select().from(removalRequest).where(eq(removalRequest.id, row.requestId)).get()!;
  const b = ctx.db.select().from(broker).where(eq(broker.slug, req.brokerSlug)).get()!;
  const stamp = now.toISOString();
  const tasks: string[] = [];
  ctx.db.transaction((tx) => {
    tx.update(emailConfirmation)
      .set({ finishedAt: stamp, result: report.result })
      .where(eq(emailConfirmation.id, jobId))
      .run();
    if (report.result === "confirmed") markSent(tx, req.id, now);
    const errors =
      report.result === "error"
        ? tx
            .select({ n: sql<number>`count(*)` })
            .from(emailConfirmation)
            .where(and(eq(emailConfirmation.requestId, req.id), eq(emailConfirmation.result, "error")))
            .get()!.n
        : 0;
    // A bot check, a dead link or repeated failures: the person can click it themselves.
    if (report.result === "blocked" || report.result === "expired" || errors >= MAX_CONFIRM_ERRORS) {
      tasks.push(askToClickLink(tx, req, b.name, stamp));
    }
    audit(tx, ctx.actor, "job.report", "email_confirmation", jobId, {
      broker: b.slug,
      result: report.result,
      tasks: tasks.length,
    });
  });
  return { job: jobId, result: report.result, requestId: req.id, listingId: req.listingId, tasks };
}
