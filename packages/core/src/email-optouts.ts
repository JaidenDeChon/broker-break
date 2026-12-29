import { and, eq, inArray, isNull } from "drizzle-orm";
import nodemailer from "nodemailer";
import { audit } from "./audit";
import { syncCatalogIfChanged } from "./catalog/sync";
import type { Context } from "./context";
import { listing, removalRequest, task } from "./db/schema";
import { keepEmail, MAX_REPLY, newMessageId, replyHeaders } from "./email-threads";
import { PdError } from "./errors";
import { newId } from "./ids";
import { entryOf, identifiersFor, setListingStatus } from "./job-common";
import { canTransition } from "./listing-status";
import { mailTls } from "./mail-certificate";
import { smtpAuth } from "./mail-oauth";
import { dueOptOuts, type EmailCandidate, fieldsFor, legalFor, recheckDate, sameTaskTarget } from "./optouts";
import { getMailbox, getOptOutEmail, type Mailbox } from "./people";

/**
 * Email opt-outs the app sends itself, from the person's own opt-out inbox,
 * when they've turned sending on: sites that take opt-outs by email, and
 * sites whose form blocked the agent but publish an address to write to.
 * No agent and no browser are involved. Replies with a confirmation link are
 * picked up by the inbox check like any other.
 */

export interface OutgoingMail {
  from: string;
  to: string;
  replyTo: string;
  subject: string;
  text: string;
  /** Set by the app, so the email can be kept and replies to it threaded. */
  messageId: string;
  inReplyTo?: string;
  references?: string[];
}
export type MailSender = (box: Mailbox, mail: OutgoingMail) => Promise<void>;

/** Sends through the person's own provider, with the inbox's login. mailFailure says why one didn't go. */
export const smtpSender: MailSender = async (box, mail) => {
  const send = box.send!;
  const transport = nodemailer.createTransport({
    host: send.host,
    port: send.port,
    secure: send.secure,
    requireTLS: !send.secure,
    // A server that doesn't answer mustn't hold up the rest of the scheduler's run.
    connectionTimeout: 20_000,
    greetingTimeout: 20_000,
    socketTimeout: 60_000,
    auth: await smtpAuth(box),
    ...mailTls(box),
  });
  await transport.sendMail(mail);
};

/** At most this many emails per tick, so a first run doesn't look like a mail blast. */
export const MAX_EMAILS_PER_TICK = 10;

const LABELS: Record<string, string> = {
  name: "Name",
  alias: "Other names",
  address: "Address",
  city: "City",
  dob: "Date of birth",
  phone: "Phone",
  email: "Email",
  relative: "Relatives",
  listing_url: "The listing",
  optout_email: "Reply to",
};

/** The letter: who the person is (only what the site needs to find them), what they ask, and on what basis. */
export function composeOptOutEmail(
  brokerName: string,
  fields: Record<string, string | string[]>,
  legal: { law: string; reason: string } | undefined,
): { subject: string; text: string } {
  const name = typeof fields.name === "string" ? fields.name : "";
  const details = Object.entries(fields)
    .filter(([k]) => k !== "optout_email")
    .map(([k, v]) => `- ${LABELS[k] ?? k}: ${Array.isArray(v) ? v.join("; ") : v}`);
  const ask = legal
    ? legal.reason
    : "Please do this under your published privacy and opt-out policy. I don't want my personal information shown, sold or shared.";
  return {
    subject: `Opt-out and deletion request${name ? `: ${name}` : ""}`,
    text: [
      "Hello,",
      "",
      `I'm asking ${brokerName} to remove my personal information from your sites and records, and to stop selling or sharing it. ${ask}`,
      "",
      "To find my records:",
      ...details,
      "",
      "Please reply to this address to confirm, or with anything else you need to complete the request.",
      "",
      "Thank you,",
      name,
    ].join("\n"),
  };
}

/** Sends the due email opt-outs. Each is recorded as sent (or an error, tried again a day later). */
export async function sendEmailOptOuts(
  ctx: Context,
  now = new Date(),
  send: MailSender = smtpSender,
): Promise<{ sent: number; failed: number }> {
  syncCatalogIfChanged(ctx);
  const { emails } = dueOptOuts(ctx, {}, now, false);
  let sent = 0;
  let failed = 0;
  for (const c of emails.slice(0, MAX_EMAILS_PER_TICK)) {
    const box = getMailbox(ctx, c.personId);
    const from = getOptOutEmail(ctx, c.personId);
    if (!box?.send || !from) continue;
    const entry = entryOf(c.broker);
    const legal = legalFor(ctx, c.personId, entry);
    const needs = [...new Set(["name" as const, ...entry.opt_out.needs])];
    const fields = fieldsFor(identifiersFor(ctx, c.personId), needs, {
      listingUrl: c.listing ? ctx.vault.open(c.listing.urlSealed, "listing.url") : undefined,
      optOutEmail: from,
    });
    const letter = composeOptOutEmail(c.broker.name, fields, legal.legal);
    // Recorded before it goes, unfinished, so nothing else takes this opt-out meanwhile (it's leased),
    // and a send can't go out twice if saving the result fails.
    const id = begin(ctx, c, legal.basis, now);
    const mail: OutgoingMail = {
      from,
      to: entry.opt_out.email!,
      replyTo: from,
      ...letter,
      messageId: newMessageId(from),
    };
    let error = false;
    try {
      await send(box, mail);
    } catch {
      // The error text can echo an address or a name back, so only that it failed is kept.
      error = true;
      console.error(`email opt-out to ${c.broker.slug} failed`);
    }
    try {
      finish(ctx, c, id, error, now, mail);
    } catch (e) {
      console.error(`email opt-out to ${c.broker.slug}: couldn't save the result (${(e as Error).name})`);
    }
    if (error) failed++;
    else sent++;
  }
  return { sent, failed };
}

function begin(ctx: Context, c: EmailCandidate, legalBasis: string, now: Date): string {
  const id = newId("opt");
  ctx.db
    .insert(removalRequest)
    .values({
      id,
      personId: c.personId,
      brokerSlug: c.broker.slug,
      listingId: c.listing?.id ?? null,
      method: "email",
      agent: ctx.actor,
      issuedAt: now.toISOString(),
      legalBasis,
    })
    .run();
  return id;
}

function finish(ctx: Context, c: EmailCandidate, id: string, error: boolean, now: Date, mail: OutgoingMail) {
  const entry = entryOf(c.broker);
  const stamp = now.toISOString();
  // A confirmation link comes back only for the site's own opt-out address, not a privacy inbox written to instead.
  const result = error
    ? "error"
    : entry.opt_out.needs_email_confirm && !c.fallback
      ? "awaiting_confirmation"
      : "submitted";
  const listingId = c.listing?.id ?? null;
  ctx.db.transaction((tx) => {
    tx.update(removalRequest)
      .set({
        finishedAt: stamp,
        result,
        ...(error ? {} : { submittedAt: stamp }),
        ...(result === "submitted" ? { dueBy: recheckDate(c.broker, listingId, now) } : {}),
      })
      .where(eq(removalRequest.id, id))
      .run();
    if (!error) {
      // A copy for the Email page, where the site's answers thread under it.
      keepEmail(ctx, tx, {
        personId: c.personId,
        brokerSlug: c.broker.slug,
        requestId: id,
        direction: "sent",
        at: stamp,
        messageId: mail.messageId,
        from: mail.from,
        to: mail.to,
        subject: mail.subject,
        body: mail.text,
      });
      // The person may have dismissed the listing while it went; that stands.
      const l = listingId
        ? tx.select({ status: listing.status }).from(listing).where(eq(listing.id, listingId)).get()
        : undefined;
      if (l && canTransition(l.status, result as "submitted"))
        setListingStatus(tx, listingId, result as "submitted", stamp);
      // The person's task for a blocked form, or for an email the app couldn't send before, is done: the email went.
      tx.update(task)
        .set({ doneAt: stamp, decision: "emailed" })
        .where(
          and(
            sameTaskTarget({ personId: c.personId, brokerSlug: c.broker.slug, listingId }),
            isNull(task.doneAt),
            c.fallback
              ? eq(task.kind, "captcha")
              : // Only the task for sending this email by hand, not a confirmation link to click.
                and(
                  eq(task.kind, "manual"),
                  inArray(
                    task.requestId,
                    tx
                      .select({ id: removalRequest.id })
                      .from(removalRequest)
                      .where(and(eq(removalRequest.method, "email"), eq(removalRequest.result, "needs_human"))),
                  ),
                ),
          ),
        )
        .run();
    }
    audit(tx, ctx.actor, "optout.email", "removal_request", id, {
      broker: c.broker.slug,
      result,
      fallback: c.fallback,
    });
  });
}

/**
 * A reply typed on the Email page, sent from the person's opt-out inbox to
 * whoever at the site wrote last, threaded under the rest. Kept like the
 * opt-out emails. Needs sending turned on for that inbox.
 */
export async function replyToThread(
  ctx: Context,
  personId: string,
  brokerSlug: string,
  text: string,
  now = new Date(),
  send: MailSender = smtpSender,
) {
  const body = text.trim();
  if (!body) throw new PdError("invalid_reply", "Write something to send.", { field: "text" });
  if (body.length > MAX_REPLY) throw new PdError("invalid_reply", "That reply is too long.", { field: "text" });
  const box = getMailbox(ctx, personId);
  const from = getOptOutEmail(ctx, personId);
  if (!box?.send || !from) {
    throw new PdError(
      "sending_off",
      'Sending is off for this inbox. Turn on "Send opt-out emails from this inbox" on the person\'s page first.',
    );
  }
  const h = replyHeaders(ctx, personId, brokerSlug);
  if (!h.to) throw new PdError("no_address", "There's no address at this site to answer yet.");
  const mail: OutgoingMail = {
    from,
    to: h.to,
    replyTo: from,
    subject: h.subject,
    text: body,
    messageId: newMessageId(from),
    inReplyTo: h.inReplyTo,
    references: h.references,
  };
  try {
    await send(box, mail);
  } catch {
    // The error text can echo an address back, so only that it failed is said.
    throw new PdError(
      "send_failed",
      "The email didn't go. Check the inbox's settings on the person's page, then try again.",
    );
  }
  const id = keepEmail(ctx, ctx.db, {
    personId,
    brokerSlug,
    requestId: h.requestId,
    direction: "sent",
    at: now.toISOString(),
    messageId: mail.messageId,
    from,
    to: mail.to,
    subject: mail.subject,
    body,
  });
  audit(ctx.db, ctx.actor, "mail.reply", "person", personId, { broker: brokerSlug });
  return { sent: true, id };
}
