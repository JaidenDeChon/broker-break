import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import { audit } from "./audit";
import { companyOf, isCompany } from "./companies";
import type { Context } from "./context";
import type { Db, Tx } from "./db";
import { broker, mailMessage, removalRequest } from "./db/schema";
import { PdError } from "./errors";
import { caseFinder, readingFor } from "./follow-ups";
import { newId } from "./ids";
import { type BrokerRow, entryOf, onDomain, signedBy } from "./job-common";
import type { InboxMessage } from "./mail";
import { companyFinder } from "./mail-aliases";
import { type MailFailure, mailFailure } from "./mail-failures";
import { canSendMail, getMailbox, getOptOutEmail, listPeople, type Mailbox, peopleWithMailbox } from "./people";
import { householdRedactor } from "./run-log";
import { getSetting, setSetting } from "./settings";

/**
 * The Email page: each person's opt-out inbox as threads, one per broker.
 * What the app sends is kept as it goes; what the inbox receives is kept only
 * when it comes from a broker's domain (or the address it was written to),
 * answers an email kept here, or was sent to an address only one broker has. Everything readable is sealed, and shown
 * with the household's values blanked until "Show details".
 */

const SEAL = {
  messageId: "mail.message_id",
  from: "mail.from",
  to: "mail.to",
  subject: "mail.subject",
  body: "mail.body",
} as const;

/** Longer bodies are cut; brokers' emails are short, and this keeps a crafted one from filling the database. */
const MAX_BODY = 100_000;
/** A reply typed in the dashboard. */
export const MAX_REPLY = 20_000;
/** The first check of a newly connected inbox looks this far back. */
export const FIRST_LOOKBACK_DAYS = 30;

const hashOf = (ctx: Context, personId: string, messageId: string) => ctx.vault.hash(messageId, `email:${personId}`);

/** A Message-ID for an email the app sends, on the sender's own domain like mail programs do. */
export function newMessageId(from: string) {
  const domain = from.split("@")[1]?.toLowerCase() || "broker-break.invalid";
  return `<${newId("eml").slice(4)}.${Date.now().toString(36)}@${domain}>`;
}

/** Plain text from an email: its text part, or its HTML with the markup taken out. Never the HTML itself. */
export function plainText(m: Pick<InboxMessage, "text" | "html">) {
  const text =
    m.text?.trim() ||
    (m.html ?? "")
      .replace(/<(script|style|title|head)[\s\S]*?<\/\1>/gi, "")
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, "\n")
      .replace(/<[^>]+>/g, "")
      .replace(/&nbsp;/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
      .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(Number.parseInt(n, 16)))
      .replace(/&(rsquo|lsquo);/g, "'")
      .replace(/&(rdquo|ldquo);/g, '"')
      .replace(/&(mdash|ndash);/g, "-")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  return text.length > MAX_BODY ? `${text.slice(0, MAX_BODY)}\n…` : text;
}

interface Keep {
  personId: string;
  brokerSlug: string;
  requestId?: string | null;
  direction: "sent" | "received";
  at: string;
  messageId: string;
  from: string;
  to: string;
  subject: string;
  body: string;
  signed?: boolean;
  answersOurs?: boolean;
  /** What a received mail says (follow-ups.ts). */
  meaning?: string;
  readingSealed?: string;
}

/** Saves one email, sealed. An email already kept (by Message-ID) is left as it is. */
export function keepEmail(ctx: Context, db: Db | Tx, m: Keep) {
  const id = newId("eml");
  const saved = db
    .insert(mailMessage)
    .values({
      id,
      personId: m.personId,
      brokerSlug: m.brokerSlug,
      requestId: m.requestId ?? null,
      direction: m.direction,
      at: m.at,
      messageHash: hashOf(ctx, m.personId, m.messageId),
      messageIdSealed: ctx.vault.seal(m.messageId, SEAL.messageId),
      fromSealed: ctx.vault.seal(m.from, SEAL.from),
      toSealed: ctx.vault.seal(m.to, SEAL.to),
      subjectSealed: ctx.vault.seal(m.subject, SEAL.subject),
      bodySealed: ctx.vault.seal(m.body.length > MAX_BODY ? m.body.slice(0, MAX_BODY) : m.body, SEAL.body),
      signed: Boolean(m.signed),
      answersOurs: Boolean(m.answersOurs),
      meaning: m.meaning ?? null,
      readingSealed: m.readingSealed ?? null,
      readAt: m.direction === "sent" ? m.at : null,
    })
    .onConflictDoNothing()
    .returning({ id: mailMessage.id })
    .all();
  return saved[0]?.id;
}

/**
 * The domains each site writes from: its own, and the one its opt-out address
 * is on. Only catalog sites and sites this person has an opt-out with: a page
 * the web search found on some other site doesn't make that site's mail kept.
 */
function siteDomains(ctx: Context, personId: string) {
  const asked = new Set(
    ctx.db
      .selectDistinct({ s: removalRequest.brokerSlug })
      .from(removalRequest)
      .where(eq(removalRequest.personId, personId))
      .all()
      .map((r) => r.s),
  );
  const out = new Map<string, string[]>();
  for (const b of ctx.db.select().from(broker).all() as BrokerRow[]) {
    if (!b.inCatalog && !asked.has(b.slug)) continue;
    const own = b.domain.toLowerCase();
    const optOut = entryOf(b).opt_out?.email?.split("@")[1]?.toLowerCase();
    const more = isCompany(b) ? companyOf(b).domains : [];
    out.set(b.slug, [...new Set([own, ...(optOut ? [optOut] : []), ...more])]);
  }
  return out;
}

const fromDomainOf = (address: string) => address.split("@")[1]?.toLowerCase() ?? "";

/** The site's mail for a slug: from one of its domains, with that domain's signature. */
const signedFor = (m: Pick<InboxMessage, "from" | "dkimPass">, domains: string[]) =>
  domains.some((d) => onDomain(fromDomainOf(m.from), d) && signedBy(m, d));

/**
 * Keeps the emails in a fetch that belong in a thread: mail from a site's
 * domain, and answers to an email the app sent (or to a site's signed one),
 * so a help desk on another domain still finds its thread. So does mail to an
 * address made for one site alone, though it counts as unsigned. A reply to
 * unverified mail doesn't: a forged email can't pull more mail in after it.
 * Returns how many were new.
 */
export function keepReceived(ctx: Context, personId: string, messages: InboxMessage[], now = new Date()) {
  const sites = siteDomains(ctx, personId);
  const byLength = [...sites.entries()]
    .flatMap(([slug, ds]) => ds.map((domain) => ({ slug, domain })))
    .sort((a, b) => b.domain.length - a.domain.length);
  const to = getOptOutEmail(ctx, personId) ?? "";
  const rows = ctx.db
    .select({
      hash: mailMessage.messageHash,
      slug: mailMessage.brokerSlug,
      requestId: mailMessage.requestId,
      direction: mailMessage.direction,
      signed: mailMessage.signed,
    })
    .from(mailMessage)
    .where(eq(mailMessage.personId, personId))
    .all();
  const seen = new Set(rows.map((r) => r.hash));
  const aliasOf = companyFinder(ctx, personId);
  const caseOf = caseFinder(ctx, personId);
  const parents = new Map(rows.filter((r) => r.direction === "sent" || r.signed).map((r) => [r.hash, r] as const));
  let added = 0;
  for (const m of messages) {
    const hash = hashOf(ctx, personId, m.id);
    if (seen.has(hash)) continue;
    const parent = [m.inReplyTo, ...(m.references ?? [])]
      .filter((x): x is string => Boolean(x))
      .map((x) => parents.get(hashOf(ctx, personId, x)))
      .find(Boolean);
    const slug =
      parent?.slug ??
      byLength.find((d) => onDomain(fromDomainOf(m.from), d.domain))?.slug ??
      aliasOf(m.to) ??
      caseOf(m);
    if (!slug) continue;
    const signed = signedFor(m, sites.get(slug) ?? []);
    const requestId = parent?.requestId ?? latestRequest(ctx, personId, slug);
    const at = Number.isNaN(m.date.getTime()) ? now : m.date;
    const id = keepEmail(ctx, ctx.db, {
      personId,
      brokerSlug: slug,
      requestId,
      direction: "received",
      at: at.toISOString(),
      messageId: m.id,
      from: m.from,
      to,
      subject: m.subject ?? "",
      body: plainText(m),
      signed,
      // Our letter's own ID, reference or address: only the company it went to has them.
      answersOurs: Boolean(parent) || caseOf(m) === slug || aliasOf(m.to) === slug,
      ...readingFor(ctx, m, parent?.direction === "sent" ? sentText(ctx, personId, slug) : undefined),
    });
    if (id) {
      seen.add(hash);
      if (signed) parents.set(hash, { hash, slug, requestId, direction: "received", signed });
      added++;
    }
  }
  if (added) audit(ctx.db, ctx.actor, "mail.keep", "person", personId, { count: added });
  return added;
}

/** The newest letter in a thread, which a reply often quotes. */
function sentText(ctx: Context, personId: string, slug: string) {
  const m = ctx.db
    .select()
    .from(mailMessage)
    .where(and(threadOf(personId, slug), eq(mailMessage.direction, "sent")))
    .orderBy(desc(mailMessage.at))
    .limit(1)
    .get();
  return m && { subject: ctx.vault.open(m.subjectSealed, SEAL.subject), text: ctx.vault.open(m.bodySealed, SEAL.body) };
}

/** The newest opt-out kept in a thread, so a broker's email is tied to the request it's about. */
function latestRequest(ctx: Context, personId: string, slug: string) {
  return (
    ctx.db
      .select({ r: mailMessage.requestId })
      .from(mailMessage)
      .where(
        and(
          eq(mailMessage.personId, personId),
          eq(mailMessage.brokerSlug, slug),
          sql`${mailMessage.requestId} is not null`,
        ),
      )
      .orderBy(desc(mailMessage.at))
      .get()?.r ?? null
  );
}

/* Inbox checks --------------------------------------------------------------- */

const CHECK_KEY = "mail.check";
const SEND_KEY = "mail.last_send";

/** Whether the spam folder was read too: "missing" when the server has none, "failed" when it wouldn't open. */
export type SpamCheck = "read" | "missing" | "failed";
/** Why reading or sending didn't work, without the server's own words. */
export type MailProblemNote = Pick<MailFailure, "code" | "message">;

export interface MailCheck {
  at: string;
  ok: boolean;
  /** The last check that worked. */
  okAt: string | null;
  /** Checks kept before these were recorded have neither. */
  problem?: MailProblemNote | null;
  spam?: SpamCheck;
}
export interface MailSend {
  at: string;
  ok: boolean;
  problem: MailProblemNote | null;
}

const noteOf = ({ code, message }: MailFailure): MailProblemNote => ({ code, message });

export const lastMailCheck = (ctx: Context, personId: string) => getSetting<MailCheck>(ctx.db, CHECK_KEY, personId);

export function recordMailCheck(
  ctx: Context,
  personId: string,
  at: Date,
  ok: boolean,
  how: { problem?: MailFailure; spam?: SpamCheck } = {},
) {
  const check: MailCheck = {
    at: at.toISOString(),
    ok,
    okAt: ok ? at.toISOString() : (lastMailCheck(ctx, personId)?.okAt ?? null),
    problem: ok ? null : noteOf(how.problem ?? mailFailure(undefined)),
    ...(how.spam ? { spam: how.spam } : {}),
  };
  setSetting(ctx.db, CHECK_KEY, check, personId);
}

/** How the last letter from this inbox went, for whatever sends one: `problem` is mailFailure's answer, or null when it went. */
export function recordMailSend(ctx: Context, personId: string, at: Date, problem: MailFailure | null) {
  const send: MailSend = { at: at.toISOString(), ok: !problem, problem: problem && noteOf(problem) };
  setSetting(ctx.db, SEND_KEY, send, personId);
}

/** Where the next check of a person's inbox starts: an hour before the last good one, or a month back the first time. */
export function checkSince(ctx: Context, personId: string, now: Date) {
  const okAt = lastMailCheck(ctx, personId)?.okAt;
  return new Date((okAt ? Date.parse(okAt) : now.getTime() - FIRST_LOOKBACK_DAYS * 86_400_000) - 3_600_000);
}

/* The page --------------------------------------------------------------------- */

type Row = typeof mailMessage.$inferSelect;

function opener(ctx: Context, reveal: boolean) {
  let redact: ((t: string) => string) | undefined;
  return (sealed: string, context: string) => {
    const text = ctx.vault.open(sealed, context);
    if (reveal) return text;
    redact ??= householdRedactor(ctx);
    return redact(text);
  };
}

const snippetOf = (body: string) => body.replace(/\s+/g, " ").trim().slice(0, 160);

/** Each person's inbox: connected or not, sending or not, how its last check and letter went, and why not. No addresses. */
export function mailboxes(ctx: Context) {
  const connected = new Set(peopleWithMailbox(ctx));
  return listPeople(ctx).map((p) => {
    const box: Mailbox | undefined = connected.has(p.id) ? getMailbox(ctx, p.id) : undefined;
    const lastCheck = lastMailCheck(ctx, p.id) ?? null;
    const lastSend = getSetting<MailSend>(ctx.db, SEND_KEY, p.id) ?? null;
    return {
      personId: p.id,
      connected: Boolean(box),
      /** The IMAP server, so the page can name the provider. */
      host: box?.host ?? null,
      sending: Boolean(box?.send),
      /** Who the person signs in with, or null for a password. */
      signedInWith: box?.auth?.type === "oauth" ? box.auth.provider : null,
      lastCheck,
      lastSend,
      /** What stops the inbox from working now, reading before sending. Null when the last of each worked. */
      problem: box ? (lastCheck?.problem ?? lastSend?.problem ?? null) : null,
    };
  });
}

/** Thread keys (person and broker) with mail, for links from elsewhere in the dashboard. Nothing readable. */
export function mailThreadKeys(ctx: Context) {
  return ctx.db
    .selectDistinct({ personId: mailMessage.personId, broker: mailMessage.brokerSlug })
    .from(mailMessage)
    .all();
}

/**
 * The thread list, newest first: the latest email's subject and first words,
 * blanked unless `reveal` (the caller audits it).
 */
export function listMailThreads(ctx: Context, opts: { personId?: string; reveal?: boolean } = {}) {
  const rows = ctx.db
    .select()
    .from(mailMessage)
    .where(opts.personId ? eq(mailMessage.personId, opts.personId) : undefined)
    .orderBy(desc(mailMessage.at))
    .all();
  const names = new Map(
    ctx.db
      .select({ slug: broker.slug, name: broker.name, domain: broker.domain })
      .from(broker)
      .all()
      .map((b) => [b.slug, b]),
  );
  const open = opener(ctx, Boolean(opts.reveal));
  const threads = new Map<string, { latest: Row; count: number; unread: number; sent: number; received: number }>();
  for (const r of rows) {
    const key = `${r.personId}|${r.brokerSlug}`;
    const t = threads.get(key) ?? { latest: r, count: 0, unread: 0, sent: 0, received: 0 };
    t.count++;
    if (r.direction === "received") t.received++;
    else t.sent++;
    if (!r.readAt) t.unread++;
    threads.set(key, t);
  }
  return [...threads.values()].map(({ latest, ...t }) => ({
    personId: latest.personId,
    broker: latest.brokerSlug,
    brokerName: names.get(latest.brokerSlug)?.name ?? latest.brokerSlug,
    domain: names.get(latest.brokerSlug)?.domain ?? "",
    at: latest.at,
    /** Who wrote last: the site (it may want something) or this side. */
    lastFrom: latest.direction,
    subject: open(latest.subjectSealed, SEAL.subject),
    snippet: snippetOf(open(latest.bodySealed, SEAL.body)),
    ...t,
  }));
}

const threadOf = (personId: string, slug: string) =>
  and(eq(mailMessage.personId, personId), eq(mailMessage.brokerSlug, slug));

function threadRows(ctx: Context, personId: string, slug: string) {
  const rows = ctx.db.select().from(mailMessage).where(threadOf(personId, slug)).orderBy(asc(mailMessage.at)).all();
  if (!rows.length) throw new PdError("thread_not_found", "There's no email with that site for this person.");
  return rows;
}

/** One thread, oldest first. Reading it changes nothing: the page marks it read when it's opened. */
export function getMailThread(ctx: Context, personId: string, slug: string, opts: { reveal?: boolean } = {}) {
  const rows = threadRows(ctx, personId, slug);
  const b = ctx.db.select().from(broker).where(eq(broker.slug, slug)).get();
  const open = opener(ctx, Boolean(opts.reveal));
  const canReply = canSendMail(ctx, personId);
  return {
    personId,
    broker: slug,
    brokerName: b?.name ?? slug,
    domain: b?.domain ?? "",
    canReply,
    /** Where a reply goes: the site's own address, never one an unverified email named. */
    replyTo: canReply ? replyHeaders(ctx, personId, slug, rows).to : null,
    messages: rows.map((r) => ({
      id: r.id,
      direction: r.direction,
      at: r.at,
      requestId: r.requestId,
      from: open(r.fromSealed, SEAL.from),
      to: open(r.toSealed, SEAL.to),
      subject: open(r.subjectSealed, SEAL.subject),
      body: open(r.bodySealed, SEAL.body),
      /** Received only: whether the site's own signature checked out. */
      signed: r.signed,
      unread: !r.readAt,
    })),
  };
}

/** How many of the sites' emails nobody has opened yet, for the menu. */
export const unreadMail = (ctx: Context) =>
  ctx.db.select({ n: sql<number>`count(*)` }).from(mailMessage).where(isNull(mailMessage.readAt)).get()!.n;

/** Marks a thread read (it was opened) or unread again, from its newest email from the site. */
export function markThread(ctx: Context, personId: string, slug: string, read: boolean, now = new Date()) {
  threadRows(ctx, personId, slug);
  if (read) {
    ctx.db
      .update(mailMessage)
      .set({ readAt: now.toISOString() })
      .where(and(threadOf(personId, slug), isNull(mailMessage.readAt)))
      .run();
    return { unread: false };
  }
  const newest = ctx.db
    .select({ id: mailMessage.id })
    .from(mailMessage)
    .where(and(threadOf(personId, slug), eq(mailMessage.direction, "received")))
    .orderBy(desc(mailMessage.at))
    .get();
  if (newest) ctx.db.update(mailMessage).set({ readAt: null }).where(eq(mailMessage.id, newest.id)).run();
  return { unread: Boolean(newest) };
}

/** What a reply carries so the site's mail program threads it with the rest. */
export function replyHeaders(ctx: Context, personId: string, slug: string, rows = threadRows(ctx, personId, slug)) {
  const b = ctx.db.select().from(broker).where(eq(broker.slug, slug)).get();
  // Only the site's own signed mail picks who the answer goes to; else where the opt-out went, or the catalog's address.
  const lastSigned = rows.filter((r) => r.direction === "received" && r.signed).at(-1);
  const lastSent = rows.filter((r) => r.direction === "sent").at(-1);
  const to = lastSigned
    ? ctx.vault.open(lastSigned.fromSealed, SEAL.from)
    : lastSent
      ? ctx.vault.open(lastSent.toSealed, SEAL.to)
      : b
        ? entryOf(b).opt_out?.email
        : undefined;
  const last = rows.at(-1)!;
  const subject = ctx.vault.open((lastSigned ?? lastSent ?? last).subjectSealed, SEAL.subject);
  return {
    to: to ?? null,
    subject: /^re:/i.test(subject) ? subject : `Re: ${subject}`,
    inReplyTo: ctx.vault.open(last.messageIdSealed, SEAL.messageId),
    references: rows.map((r) => ctx.vault.open(r.messageIdSealed, SEAL.messageId)).slice(-20),
    requestId: last.requestId,
  };
}
