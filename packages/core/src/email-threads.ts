import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import { audit } from "./audit";
import type { Context } from "./context";
import type { Db, Tx } from "./db";
import { broker, mailMessage } from "./db/schema";
import { PdError } from "./errors";
import { newId } from "./ids";
import { type BrokerRow, entryOf, onDomain } from "./job-common";
import type { InboxMessage } from "./mail";
import { getMailbox, getOptOutEmail, listPeople, type Mailbox, peopleWithMailbox } from "./people";
import { householdRedactor } from "./run-log";
import { getSetting, setSetting } from "./settings";

/**
 * The Email page: each person's opt-out inbox as threads, one per broker.
 * What the app sends is kept as it goes; what the inbox receives is kept only
 * when it comes from a broker's domain (or the address it was written to),
 * or answers an email kept here. Everything readable is sealed, and shown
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
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
      .replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, "\n")
      .replace(/<[^>]+>/g, "")
      .replace(/&nbsp;/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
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
      readAt: m.direction === "sent" ? m.at : null,
    })
    .onConflictDoNothing()
    .returning({ id: mailMessage.id })
    .all();
  return saved[0]?.id;
}

/** The domains a broker writes from: its own, and the one its opt-out address is on. Longest first. */
function brokerDomains(ctx: Context) {
  const out: { domain: string; slug: string }[] = [];
  for (const b of ctx.db.select().from(broker).all() as BrokerRow[]) {
    out.push({ domain: b.domain.toLowerCase(), slug: b.slug });
    const addr = entryOf(b).opt_out?.email;
    const d = addr?.split("@")[1]?.toLowerCase();
    if (d && d !== b.domain.toLowerCase()) out.push({ domain: d, slug: b.slug });
  }
  return out.sort((a, b) => b.domain.length - a.domain.length);
}

/**
 * Keeps the emails in a fetch that belong in a thread: answers to an email
 * kept here, then mail from a broker's domain. Returns how many were new.
 */
export function keepReceived(ctx: Context, personId: string, messages: InboxMessage[]) {
  const domains = brokerDomains(ctx);
  const to = getOptOutEmail(ctx, personId) ?? "";
  // Threads by the Message-IDs kept for this person, so a reply from a help desk on another domain finds its thread.
  const known = new Map(
    ctx.db
      .select({ hash: mailMessage.messageHash, slug: mailMessage.brokerSlug, requestId: mailMessage.requestId })
      .from(mailMessage)
      .where(eq(mailMessage.personId, personId))
      .all()
      .map((r) => [r.hash, r] as const),
  );
  let added = 0;
  for (const m of messages) {
    const hash = hashOf(ctx, personId, m.id);
    if (known.has(hash)) continue;
    const parent = [m.inReplyTo, ...(m.references ?? [])]
      .filter((x): x is string => Boolean(x))
      .map((x) => known.get(hashOf(ctx, personId, x)))
      .find(Boolean);
    const fromDomain = m.from.split("@")[1]?.toLowerCase() ?? "";
    const slug = parent?.slug ?? domains.find((d) => onDomain(fromDomain, d.domain))?.slug;
    if (!slug) continue;
    const brokerDomain = ctx.db.select({ d: broker.domain }).from(broker).where(eq(broker.slug, slug)).get()?.d ?? "";
    const id = keepEmail(ctx, ctx.db, {
      personId,
      brokerSlug: slug,
      requestId: parent?.requestId ?? latestRequest(ctx, personId, slug),
      direction: "received",
      at: m.date.toISOString(),
      messageId: m.id,
      from: m.from,
      to,
      subject: m.subject ?? "",
      body: plainText(m),
      signed: m.dkimPass.some((d) => onDomain(d, brokerDomain)),
    });
    if (id) {
      known.set(hash, { hash, slug, requestId: parent?.requestId ?? null });
      added++;
    }
  }
  if (added) audit(ctx.db, ctx.actor, "mail.keep", "person", personId, { count: added });
  return added;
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
export interface MailCheck {
  at: string;
  ok: boolean;
  /** The last check that worked. */
  okAt: string | null;
}

export const lastMailCheck = (ctx: Context, personId: string) => getSetting<MailCheck>(ctx.db, CHECK_KEY, personId);

export function recordMailCheck(ctx: Context, personId: string, at: Date, ok: boolean) {
  const okAt = ok ? at.toISOString() : (lastMailCheck(ctx, personId)?.okAt ?? null);
  setSetting(ctx.db, CHECK_KEY, { at: at.toISOString(), ok, okAt } satisfies MailCheck, personId);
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

/** Each person's inbox: connected or not, sending or not, and how its last check went. No addresses. */
export function mailboxes(ctx: Context) {
  const connected = new Set(peopleWithMailbox(ctx));
  return listPeople(ctx).map((p) => {
    const box: Mailbox | undefined = connected.has(p.id) ? getMailbox(ctx, p.id) : undefined;
    return {
      personId: p.id,
      connected: Boolean(box),
      /** The IMAP server, so the page can name the provider. */
      host: box?.host ?? null,
      sending: Boolean(box?.send),
      lastCheck: lastMailCheck(ctx, p.id) ?? null,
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

/** One thread, oldest first. Opening it marks the broker's emails read. */
export function getMailThread(
  ctx: Context,
  personId: string,
  slug: string,
  opts: { reveal?: boolean; now?: Date } = {},
) {
  const where = and(eq(mailMessage.personId, personId), eq(mailMessage.brokerSlug, slug));
  const rows = ctx.db.select().from(mailMessage).where(where).orderBy(asc(mailMessage.at)).all();
  if (!rows.length) throw new PdError("thread_not_found", "There's no email with that site for this person.");
  const b = ctx.db.select().from(broker).where(eq(broker.slug, slug)).get();
  ctx.db
    .update(mailMessage)
    .set({ readAt: (opts.now ?? new Date()).toISOString() })
    .where(and(where, isNull(mailMessage.readAt)))
    .run();
  const open = opener(ctx, Boolean(opts.reveal));
  return {
    personId,
    broker: slug,
    brokerName: b?.name ?? slug,
    domain: b?.domain ?? "",
    canReply: Boolean(getMailbox(ctx, personId)?.send),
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

/** How many of the broker's emails nobody has opened yet, for the menu. */
export const unreadMail = (ctx: Context) =>
  ctx.db.select({ n: sql<number>`count(*)` }).from(mailMessage).where(isNull(mailMessage.readAt)).get()!.n;

/** Marks a thread unread again, from its newest email from the site. */
export function markThreadUnread(ctx: Context, personId: string, slug: string) {
  const newest = ctx.db
    .select({ id: mailMessage.id })
    .from(mailMessage)
    .where(
      and(eq(mailMessage.personId, personId), eq(mailMessage.brokerSlug, slug), eq(mailMessage.direction, "received")),
    )
    .orderBy(desc(mailMessage.at))
    .get();
  if (newest) ctx.db.update(mailMessage).set({ readAt: null }).where(eq(mailMessage.id, newest.id)).run();
  return { unread: Boolean(newest) };
}

/** What a reply carries so the broker's mail program threads it with the rest. */
export function replyHeaders(ctx: Context, personId: string, slug: string) {
  const rows = ctx.db
    .select()
    .from(mailMessage)
    .where(and(eq(mailMessage.personId, personId), eq(mailMessage.brokerSlug, slug)))
    .orderBy(asc(mailMessage.at))
    .all();
  if (!rows.length) throw new PdError("thread_not_found", "There's no email with that site for this person.");
  const lastIn = rows.filter((r) => r.direction === "received").at(-1);
  const last = rows.at(-1)!;
  const subject = ctx.vault.open((lastIn ?? last).subjectSealed, SEAL.subject);
  return {
    // Answer whoever wrote last from the site; with no answer yet, write to where the opt-out went.
    to: lastIn ? ctx.vault.open(lastIn.fromSealed, SEAL.from) : ctx.vault.open(last.toSealed, SEAL.to),
    subject: /^re:/i.test(subject) ? subject : `Re: ${subject}`,
    inReplyTo: ctx.vault.open(last.messageIdSealed, SEAL.messageId),
    references: rows.map((r) => ctx.vault.open(r.messageIdSealed, SEAL.messageId)).slice(-20),
    requestId: last.requestId,
  };
}
