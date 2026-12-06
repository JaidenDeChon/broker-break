import { and, eq, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { audit } from "./audit";
import type { Context } from "./context";
import { broker, emailConfirmation, removalRequest, task } from "./db/schema";
import { PdError } from "./errors";
import { newId } from "./ids";
import { type BrokerRow, HOUR, leaseCutoff, leaseExpiry, onDomain, RETRY_AFTER_HOURS } from "./job-common";
import { askToClickLink, markSent } from "./optouts";
import { getMailbox, type Mailbox } from "./people";

/**
 * Email confirmations. Some brokers only act once a link they email is
 * clicked. `checkMail` reads each person's opt-out inbox (that inbox only),
 * keeps just the confirmation link, sealed, and a confirm job has an agent
 * open it in the browser. With no mailbox, or no email within a day or two,
 * the person gets a task to click it themselves.
 */

/** Without a link by then, the person is asked to click it themselves. */
export const CONFIRM_WAIT_HOURS = 48;
/** How far back to look before a request was sent, for clock skew between us and the mail server. */
const LOOKBACK_MS = HOUR;

export interface InboxMessage {
  from: string;
  date: Date;
  subject?: string;
  html?: string;
  text?: string;
}

/** Reads messages received since a time. Tests pass their own; the default speaks IMAP. */
export type MailFetcher = (mailbox: Mailbox, since: Date) => Promise<InboxMessage[]>;

export const imapFetcher: MailFetcher = async (mailbox, since) => {
  const client = new ImapFlow({
    host: mailbox.host,
    port: mailbox.port,
    secure: mailbox.secure,
    auth: { user: mailbox.user, pass: mailbox.password },
    logger: false,
  });
  await client.connect();
  const out: InboxMessage[] = [];
  try {
    const lock = await client.getMailboxLock("INBOX");
    try {
      const uids = (await client.search({ since }, { uid: true })) || [];
      if (uids.length) {
        for await (const msg of client.fetch(uids, { source: true }, { uid: true })) {
          if (!msg.source) continue;
          const mail = await simpleParser(msg.source);
          out.push({
            from: mail.from?.value[0]?.address ?? "",
            date: mail.date ?? new Date(0),
            subject: mail.subject,
            html: typeof mail.html === "string" ? mail.html : undefined,
            text: mail.text,
          });
        }
      }
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => {});
  }
  return out;
};

const LINK_WORDS = /confirm|verif|opt-?out|remov|suppress|delete|privacy/i;
const NOT_THESE = /unsubscribe|login|sign-?in|account|terms|help|support/i;

/**
 * Confirmation links in an email: https links on the broker's own domain,
 * best guess first. Links elsewhere are ignored, so a forged email can't
 * send the agent to another site.
 */
export function extractConfirmLinks(msg: Pick<InboxMessage, "html" | "text">, domain: string): string[] {
  const found = new Set<string>();
  const raw = [
    ...[...(msg.html ?? "").matchAll(/href\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1]!),
    ...[...(msg.text ?? "").matchAll(/https:\/\/[^\s<>"')\]]+/g)].map((m) => m[0]),
  ];
  for (const r of raw) {
    let u: URL;
    try {
      u = new URL(r.replace(/&amp;/g, "&"));
    } catch {
      continue;
    }
    if (u.protocol !== "https:" || !onDomain(u.hostname.toLowerCase(), domain)) continue;
    found.add(u.toString());
  }
  const score = (l: string) => (LINK_WORDS.test(l) ? 2 : 0) - (NOT_THESE.test(l) ? 3 : 0);
  return [...found].filter((l) => score(l) >= 0).sort((a, b) => score(b) - score(a));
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
 * Checks each person's opt-out inbox for confirmation emails and records the
 * links. Returns counts only. A mailbox that fails is reported by person id,
 * without the error text (it can hold the address).
 */
export async function checkMail(ctx: Context, now = new Date(), fetch: MailFetcher = imapFetcher) {
  const waiting = waitingForLink(ctx);
  const byPerson = new Map<string, typeof waiting>();
  for (const w of waiting) byPerson.set(w.request.personId, [...(byPerson.get(w.request.personId) ?? []), w]);
  const result = { checked: 0, linksFound: 0, failed: [] as string[] };

  for (const [personId, requests] of byPerson) {
    const mailbox = getMailbox(ctx, personId);
    if (!mailbox) continue;
    const since = new Date(Math.min(...requests.map((r) => Date.parse(r.request.submittedAt!))) - LOOKBACK_MS);
    let messages: InboxMessage[];
    try {
      messages = await fetch(mailbox, since);
    } catch {
      result.failed.push(personId);
      continue;
    }
    result.checked++;
    // Oldest request first: with two listings on one broker, each email confirms one of them.
    const used = new Set<string>();
    for (const r of requests.sort((a, b) => a.request.submittedAt!.localeCompare(b.request.submittedAt!))) {
      const sent = Date.parse(r.request.submittedAt!) - LOOKBACK_MS;
      for (const m of messages.sort((a, b) => a.date.getTime() - b.date.getTime())) {
        const key = `${m.from}|${m.date.toISOString()}|${m.subject ?? ""}`;
        if (used.has(key) || m.date.getTime() < sent) continue;
        const fromDomain = m.from.split("@")[1]?.toLowerCase() ?? "";
        if (!onDomain(fromDomain, r.broker.domain)) continue;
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
    if (getMailbox(ctx, w.request.personId) && waited < CONFIRM_WAIT_HOURS * HOUR) continue;
    if (hasOpenTask(ctx, w.request.id)) continue;
    const asked = ctx.db
      .select({ id: task.id })
      .from(task)
      .where(and(eq(task.requestId, w.request.id), eq(task.kind, "manual")))
      .get();
    if (asked) continue;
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
        .values({ id, requestId: c.request.id, linkSealed: c.row.linkSealed, foundAt: c.row.foundAt })
        .run();
    }
    tx.update(emailConfirmation)
      .set({ issuedAt: stamp, agent: ctx.actor })
      .where(and(eq(emailConfirmation.id, id), isNull(emailConfirmation.issuedAt)))
      .run();
    audit(tx, ctx.actor, "job.issue", "email_confirmation", id, {
      personId: c.request.personId,
      broker: c.broker.slug,
    });
  });
  return {
    id,
    kind: "confirm",
    personId: c.request.personId,
    issuedAt: stamp,
    leaseExpiresAt: leaseExpiry(now),
    broker: { slug: c.broker.slug, name: c.broker.name, domain: c.broker.domain },
    link: ctx.vault.open(c.row.linkSealed, "confirmation.link"),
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
    // A bot check or a dead link: the person can click a fresh one.
    if (report.result === "blocked" || report.result === "expired") tasks.push(askToClickLink(tx, req, b.name, stamp));
    audit(tx, ctx.actor, "job.report", "email_confirmation", jobId, { broker: b.slug, result: report.result });
  });
  return { job: jobId, result: report.result, requestId: req.id, listingId: req.listingId, tasks };
}
