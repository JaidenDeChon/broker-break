import { and, asc, desc, eq, isNotNull, isNull, lte, ne } from "drizzle-orm";
import { audit } from "./audit";
import { autopilotOn } from "./autopilot";
import { companyOf, isCompany, nameKey } from "./companies";
import type { Context } from "./context";
import type { Tx } from "./db";
import { broker, emailConfirmation, listing, mailMessage, person, privacyCase, removalRequest } from "./db/schema";
import { plainText, replyHeaders } from "./email-threads";
import { newId } from "./ids";
import { type BrokerRow, DAY, entryOf, identifiersFor, onDomain, signedBy } from "./job-common";
import { enforcementOf } from "./jurisdictions";
import {
  type AnswerKind,
  answerLetter,
  detailsLetter,
  type FollowUp,
  finalNotice,
  idLetter,
  type Letter,
  partialLetter,
  reminderLetter,
} from "./letter-text";
import {
  answerDaysFor,
  type CaseRow,
  closeCase,
  inDays,
  knownEmails,
  type LetterDeps,
  letterBudget,
  letterWriters,
  openCase,
  sendFirstLetters,
  sendLetter,
} from "./letters";
import { extractConfirmLinks, type InboxMessage } from "./mail";
import { companyFinder } from "./mail-aliases";
import { fieldsFor, legalFor } from "./optouts";
import { readIdDocument } from "./people";
import {
  bounceOf,
  type DetailKind,
  namesAddress,
  onPlatformOf,
  onRequestPlatform,
  type ReplyReading,
  type ReplyRule,
  readReply,
} from "./reply-reader";
import { getSetting } from "./settings";
import { resolveSetting } from "./settings-keys";

/**
 * What happens after a letter: the app reads each answer, replies to what the
 * company asks for or objects to, reminds the ones that stay silent, and
 * closes the case, all by itself. Adapted from f-ck_data_brokers (MIT), see
 * THIRD_PARTY_NOTICES.md.
 *
 * A reply only counts when it certainly comes from the company: signed by its
 * own domain, or an answer to a letter only it got. Details are sent only to
 * an address that passes the same test, and each kind of letter goes once per
 * case, so two machines answering each other stop by themselves.
 */

/** Without an answer to a reminder or an answer of ours. */
export const SILENCE_DAYS = 14;
/** What the final notice gives a company. */
export const NOTICE_DAYS = 7;
/** Tries at a company's form before it counts as not working. */
const MAX_FORM_TRIES = 3;
const FORM_RETRY_DAYS = 14;

/** What the app did about a reply, for the Email page. */
export const REPLY_ACTIONS = [
  "closed",
  "noted",
  "answered",
  "gave_details",
  "sent_id",
  "filling_form",
  "opening_link",
  "wrote_new_address",
  "asked_about_rest",
  "unverified",
  "nothing",
] as const;
export type ReplyAction = (typeof REPLY_ACTIONS)[number];

const READING_SEAL = "mail.reading";
/** Rules a person taught, oldest first (reply-reader.ts checks each). */
export const TAUGHT_RULES_KEY = "letters.reply_rules";

type StoredReading = Pick<
  ReplyReading,
  "meaning" | "asks" | "newAddress" | "formLinks" | "mentionsAddresses" | "emailSearchOnly" | "theirRef"
>;

/* Reading ---------------------------------------------------------------------- */

const HREF = /<a\b[^>]*href\s*=\s*["'](https:[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
/** A mail's text with its links kept, which plainText drops: a form often hides behind "click here". */
const readable = (m: Pick<InboxMessage, "text" | "html">) =>
  m.html
    ? plainText({ html: m.html.replace(HREF, (_, url: string, label: string) => `${label} ${url}`) })
    : (m.text ?? "");

/** Reads a mail as it's kept. What it means is stored with it, sealed, and acted on in the same tick. */
export function readingFor(ctx: Context, m: InboxMessage, sent?: { subject: string; text: string }) {
  if (!autopilotOn(ctx)) return {};
  const mail = { from: m.from, subject: m.subject ?? "", text: readable(m) };
  const reading = readReply(
    { ...mail, headers: m.headers, sentSubject: sent?.subject, sentText: sent?.text },
    getSetting<ReplyRule[]>(ctx.db, TAUGHT_RULES_KEY) ?? [],
  );
  const { meaning, asks, newAddress, formLinks, mentionsAddresses, emailSearchOnly, theirRef } = reading;
  const kept: StoredReading = { meaning, asks, newAddress, formLinks, mentionsAddresses, emailSearchOnly, theirRef };
  return { meaning, readingSealed: ctx.vault.seal(JSON.stringify(kept), READING_SEAL) };
}

/** Finds whose case a mail belongs to when neither its thread nor its sender says: by our reference, or as a bounce. */
export function caseFinder(ctx: Context, personId: string): (m: InboxMessage) => string | null {
  if (!autopilotOn(ctx)) return () => null;
  const open = ctx.db
    .select()
    .from(privacyCase)
    .where(and(eq(privacyCase.personId, personId), ne(privacyCase.state, "closed")))
    .all();
  if (!open.length) return () => null;
  return (m) => {
    const text = `${m.subject ?? ""}\n${m.text ?? m.html ?? ""}`;
    const named = open.find((c) => text.includes(c.ref));
    if (named) return named.brokerSlug;
    const bounce = bounceOf({ from: m.from, subject: m.subject ?? "", text, headers: m.headers });
    const to = bounce.bounced ? bounce.address?.toLowerCase() : undefined;
    return (to && open.find((c) => c.toAddress?.toLowerCase() === to)?.brokerSlug) || null;
  };
}

/** The domains a company's own mail comes from. */
function domainsFor(b: BrokerRow): string[] {
  const optOut = entryOf(b).opt_out?.email?.split("@")[1]?.toLowerCase();
  return [...new Set([b.domain, ...(isCompany(b) ? companyOf(b).domains : []), ...(optOut ? [optOut] : [])])];
}

/** Whether a host is the company's own, or its account at a privacy request service. */
const isTheirs = (b: BrokerRow, host: string) =>
  domainsFor(b).some((d) => onDomain(host, d)) || onPlatformOf(host, namesOf(b));

/** What the company may be called at a request service: its name, and its domains without their endings. */
const namesOf = (b: BrokerRow) => [
  ...(nameKey(b.name) ? [nameKey(b.name)] : []),
  ...domainsFor(b).map((d) => d.split(".").at(-2) ?? ""),
];

/**
 * Links a company asks to have clicked, from the mails just fetched. An agent
 * opens each one like any confirmation link (mail.ts). Only links on the
 * company's own domain or its privacy request service, in mail that's its own.
 */
export function caseLinks(ctx: Context, personId: string, messages: InboxMessage[], now: Date): number {
  if (!autopilotOn(ctx)) return 0;
  const open = ctx.db
    .select({ c: privacyCase, b: broker })
    .from(privacyCase)
    .innerJoin(broker, eq(broker.slug, privacyCase.brokerSlug))
    .where(and(eq(privacyCase.personId, personId), ne(privacyCase.state, "closed"), isNotNull(privacyCase.requestId)))
    .all();
  if (!open.length) return 0;
  const byAlias = companyFinder(ctx, personId);
  let found = 0;
  for (const m of messages) {
    const text = `${m.subject ?? ""}\n${readable(m)}`;
    const from = m.from.split("@")[1]?.toLowerCase() ?? "";
    const hit = open.find(({ c, b }) => {
      const own = domainsFor(b).some((d) => onDomain(from, d) && signedBy(m, d));
      const ours = text.includes(c.ref) || byAlias(m.to) === b.slug;
      return own || (ours && isTheirs(b, from));
    });
    if (
      !hit ||
      readReply({ from: m.from, subject: m.subject ?? "", text, headers: m.headers }).meaning !== "click_link"
    )
      continue;
    const hosts = [...domainsFor(hit.b), ...(isTheirs(hit.b, from) ? [from] : [])];
    const link = hosts.map((d) => extractConfirmLinks(m, d)[0]).find(Boolean);
    const emailHash = ctx.vault.hash(m.id, `email:${personId}`);
    const used = ctx.db.select().from(emailConfirmation).where(eq(emailConfirmation.emailHash, emailHash)).get();
    if (!link || used) continue;
    const id = newId("cnf");
    ctx.db.transaction((tx) => {
      tx.insert(emailConfirmation)
        .values({
          id,
          requestId: hit.c.requestId!,
          linkSealed: ctx.vault.seal(link, "confirmation.link"),
          emailHash,
          foundAt: now.toISOString(),
        })
        .run();
      tx.update(removalRequest)
        .set({ result: "awaiting_confirmation" })
        .where(eq(removalRequest.id, hit.c.requestId!))
        .run();
      audit(tx, ctx.actor, "mail.link", "email_confirmation", id, { broker: hit.b.slug });
    });
    found++;
  }
  return found;
}

/* Acting ------------------------------------------------------------------------- */

type MailRow = typeof mailMessage.$inferSelect;
type PersonRow = typeof person.$inferSelect;

interface Turn {
  ctx: Context;
  now: Date;
  deps: LetterDeps;
  person: PersonRow;
  /** Letters that may still go this tick. */
  left: number;
  sent: number;
}

/** Everything a follow-up says about the first letter. */
function about(ctx: Context, c: CaseRow, name: string): FollowUp {
  const first = c.requestId
    ? ctx.db
        .select()
        .from(mailMessage)
        .where(and(eq(mailMessage.requestId, c.requestId), eq(mailMessage.direction, "sent")))
        .orderBy(asc(mailMessage.at))
        .limit(1)
        .get()
    : undefined;
  return {
    subject: first ? ctx.vault.open(first.subjectSealed, "mail.subject") : `Privacy request [${c.ref}]`,
    sentOn: c.openedAt.slice(0, 10),
    ref: c.ref,
    name,
  };
}

const update = (tx: Tx | Context["db"], id: string, set: Partial<typeof privacyCase.$inferInsert>, now: Date) =>
  tx
    .update(privacyCase)
    .set({ ...set, updatedAt: now.toISOString() })
    .where(eq(privacyCase.id, id))
    .run();

/**
 * Sends a follow-up once per case and kind. It's noted before it goes, so a
 * crash can't send it twice, and the note is taken back when it certainly
 * didn't go. False: not sent, and the caller leaves things as they were.
 */
async function send(
  t: Turn,
  c: CaseRow,
  kind: string,
  letter: Letter,
  next: Partial<typeof privacyCase.$inferInsert>,
  opts: { to?: string; attachments?: Parameters<typeof sendLetter>[1]["attachments"] } = {},
): Promise<boolean> {
  const { ctx, now } = t;
  const to = opts.to ?? c.toAddress;
  if (!to || t.left <= 0 || c.sent.includes(kind)) return false;
  update(ctx.db, c.id, { sent: [...c.sent, kind] }, now);
  const thread = threadHeaders(ctx, c);
  const { failure } = await sendLetter(
    ctx,
    {
      personId: c.personId,
      brokerSlug: c.brokerSlug,
      requestId: c.requestId,
      to,
      letter,
      ...thread,
      attachments: opts.attachments,
    },
    now,
    t.deps,
  );
  if (failure?.badAddress) {
    // Trying that address again won't help, so this letter stays noted as tried and the case moves on.
    if (to === c.toAddress) bounced(t, c, brokerOf(ctx, c.brokerSlug));
    return false;
  }
  if (failure) {
    update(ctx.db, c.id, { sent: c.sent }, now);
    // The inbox can't send now, so nothing else goes this tick either.
    t.left = 0;
    return false;
  }
  t.left--;
  t.sent++;
  c.sent = [...c.sent, kind];
  // Never sooner than the company's own time to answer.
  const silence = inDays(now, SILENCE_DAYS);
  update(ctx.db, c.id, { nextAt: c.nextAt && c.nextAt > silence ? c.nextAt : silence, ...next }, now);
  audit(ctx.db, ctx.actor, "letter.follow_up", "privacy_case", c.id, { broker: c.brokerSlug, kind });
  return true;
}

function threadHeaders(ctx: Context, c: CaseRow) {
  try {
    const { inReplyTo, references } = replyHeaders(ctx, c.personId, c.brokerSlug);
    return { inReplyTo, references };
  } catch {
    // The first contact was a form, so there's no thread yet.
    return {};
  }
}

export const nameFor = (ctx: Context, personId: string) =>
  String(fieldsFor(identifiersFor(ctx, personId), ["name"], {}).name ?? "");

interface Trust {
  /** From the company, or from whoever got our letter. */
  ok: boolean;
  /** Where an answer that gives nothing away may go, when it isn't the address we wrote to. */
  replyTo?: string;
  /** Where personal details may go: only an address the company's own signature vouches for. */
  safeTo?: string;
}

/** Whether a mail certainly comes from the company, and where an answer to it may go. */
function trust(ctx: Context, m: MailRow, b: BrokerRow): Trust {
  if (!m.signed && !m.answersOurs) return { ok: false };
  const from = ctx.vault.open(m.fromSealed, "mail.from").toLowerCase();
  if (/^(no-?reply|do-?not-?reply)/.test(from) || !isTheirs(b, from.split("@")[1] ?? "")) return { ok: true };
  if (!m.signed) return { ok: true, ...(onRequestPlatform(from) ? { replyTo: from } : {}) };
  return { ok: true, replyTo: from, safeTo: from };
}

/** A link an agent may take to their form: on their own site, their request service, or the page the list gives. */
function trustedForm(b: BrokerRow, links: string[]): string | null {
  const ok = links.find((l) => URL.canParse(l) && isTheirs(b, new URL(l).hostname.toLowerCase()));
  return ok ?? entryOf(b).opt_out?.url ?? null;
}

/** The details they asked for that the setup choice lets the app give. Never an ID number, never a guess. */
function askedFields(ctx: Context, c: CaseRow, asks: DetailKind[]) {
  if (!resolveSetting(ctx, "letters.share_details", c.personId)) return {};
  const kinds = { address: "address", phone: "phone", dob: "dob", email: "email" } as const;
  const needs = asks.flatMap((a) => (a in kinds ? [kinds[a as keyof typeof kinds]] : []));
  const fields = fieldsFor(identifiersFor(ctx, c.personId), [...new Set(needs)], {});
  const urls = asks.includes("listing_url")
    ? ctx.db
        .select({ url: listing.urlSealed })
        .from(listing)
        .where(
          and(
            eq(listing.personId, c.personId),
            eq(listing.brokerSlug, c.brokerSlug),
            ne(listing.status, "removed"),
            ne(listing.status, "dismissed"),
          ),
        )
        .all()
        .map((l) => ctx.vault.open(l.url, "listing.url"))
    : [];
  return { ...fields, ...(urls.length ? { listing_url: urls } : {}) };
}

/** Does what one reply calls for. Null: out of letters for this tick, so it's read again on the next. */
async function act(t: Turn, m: MailRow, c: CaseRow, b: BrokerRow): Promise<ReplyAction | null> {
  const { ctx, now } = t;
  const r = JSON.parse(ctx.vault.open(m.readingSealed!, READING_SEAL)) as StoredReading;
  if (r.meaning === "bounced") return bounced(t, c, b);
  const from = trust(ctx, m, b);
  if (!from.ok) return "unverified";
  if (r.theirRef && !c.theirRefSealed) {
    update(ctx.db, c.id, { theirRefSealed: ctx.vault.seal(r.theirRef, "case.their_ref") }, now);
  }
  const f = about(ctx, c, nameFor(ctx, c.personId));
  const reply = { to: from.replyTo ?? c.toAddress ?? undefined };
  const answer = async (kind: AnswerKind): Promise<ReplyAction | null> => {
    if (c.sent.includes(kind)) return "noted";
    return (await send(t, c, kind, answerLetter(f, kind), { state: "answered" }, reply)) ? "answered" : null;
  };
  const close = (outcome: Parameters<typeof closeCase>[3]): ReplyAction => {
    ctx.db.transaction((tx) => closeCase(ctx, tx, c, outcome, now));
    return "closed";
  };

  switch (r.meaning) {
    case "done":
    case "suppressed":
    case "no_record": {
      if (r.emailSearchOnly && !c.sent.includes("search_again")) return answer("search_again");
      const ours = knownEmails(ctx, c.personId);
      const named = ours.filter((a) => r.mentionsAddresses.some((n) => namesAddress(n, a)));
      const missing = named.length ? ours.filter((a) => !named.includes(a)) : [];
      if (missing.length && !c.sent.includes("partial")) {
        const sent = await send(t, c, "partial", partialLetter(f, missing), { state: "answered" }, reply);
        return sent ? "asked_about_rest" : null;
      }
      return close(r.meaning === "done" ? "deleted" : r.meaning === "suppressed" ? "opted_out" : "no_record");
    }
    case "received":
      if (c.state === "waiting") update(ctx.db, c.id, { state: "received" }, now);
      return "noted";
    case "wants_id": {
      if (!c.sent.includes("wants_id")) return answer("wants_id");
      // Asked again: the person's own setup choice decides.
      if (!resolveSetting(ctx, "optout.send_id_without_asking", c.personId) || !t.person.idDocumentPath) return "noted";
      if (c.sent.includes("id") || !from.safeTo) return "noted";
      const id = readIdDocument(ctx, c.personId);
      const attachments = [
        { filename: `id.${id.type.split("/")[1] ?? "bin"}`, content: id.bytes, contentType: id.type },
      ];
      const sent = await send(t, c, "id", idLetter(f), { state: "answered" }, { to: from.safeTo, attachments });
      return sent ? "sent_id" : null;
    }
    case "wants_details": {
      const fields = askedFields(ctx, c, r.asks as DetailKind[]);
      if (Object.keys(fields).length && !c.sent.includes("details") && from.safeTo) {
        const sent = await send(t, c, "details", detailsLetter(f, fields), { state: "answered" }, { to: from.safeTo });
        return sent ? "gave_details" : null;
      }
      return answer("wants_details");
    }
    case "use_form": {
      const formUrl = trustedForm(b, r.formLinks);
      if (!formUrl || c.sent.includes("form_failed")) return answer("use_form");
      update(ctx.db, c.id, { state: "form", formUrl, nextAt: null }, now);
      return "filling_form";
    }
    case "click_link": {
      const link = c.requestId
        ? ctx.db.select().from(emailConfirmation).where(eq(emailConfirmation.requestId, c.requestId)).get()
        : undefined;
      return link ? "opening_link" : answer("form_broken");
    }
    case "refused": {
      if (!c.sent.includes("refused")) return answer("refused");
      const enforcer = lawful(ctx, t.person, b);
      if (!enforcer) return close("refused");
      if (c.state === "final_notice") {
        complain(ctx, c, now);
        return close("refused");
      }
      const by = inDays(now, NOTICE_DAYS);
      const notice = finalNotice(f, enforcer.regulator, by.slice(0, 10), true);
      return (await send(t, c, "final_notice", notice, { state: "final_notice", nextAt: by }, reply))
        ? "answered"
        : null;
    }
    case "moved": {
      const address = r.newAddress?.toLowerCase();
      const domain = address?.split("@")[1] ?? "";
      // Only an address on the company's own domain: anyone could name another.
      if (!address || address === c.toAddress || !domainsFor(b).some((d) => onDomain(domain, d))) return "noted";
      const sent = await resend(t, c, address);
      return sent ? "wrote_new_address" : c.sent.includes("moved") ? "noted" : null;
    }
    default:
      return "nothing";
  }
}

/** The regulator someone may complain to about this company, when their state's law reaches it. */
const lawful = (ctx: Context, p: PersonRow, b: BrokerRow) =>
  legalFor(ctx, p.id, entryOf(b)).legal ? enforcementOf(p.jurisdiction) : undefined;

/** A complaint is ready to read (cases.ts writes it when it's opened). Never filed by the app. */
const complain = (ctx: Context, c: CaseRow, now: Date) =>
  update(ctx.db, c.id, { complaintAt: c.complaintAt ?? now.toISOString() }, now);

/** The first letter again, word for word, to another address of theirs. */
async function resend(t: Turn, c: CaseRow, to: string): Promise<boolean> {
  const { ctx } = t;
  const first = c.requestId
    ? ctx.db
        .select()
        .from(mailMessage)
        .where(and(eq(mailMessage.requestId, c.requestId), eq(mailMessage.direction, "sent")))
        .orderBy(asc(mailMessage.at))
        .limit(1)
        .get()
    : undefined;
  if (!first) return false;
  const letter = {
    subject: ctx.vault.open(first.subjectSealed, "mail.subject"),
    text: ctx.vault.open(first.bodySealed, "mail.body"),
  };
  const days = answerDaysFor(t.person.jurisdiction, false);
  return send(t, c, "moved", letter, { state: "waiting", toAddress: to, nextAt: inDays(t.now, days) }, { to });
}

/** The letter came back: their form is next, or nothing works and that's on record. */
function bounced(t: Turn, c: CaseRow, b: BrokerRow): ReplyAction {
  const { ctx, now } = t;
  const formUrl = entryOf(b).opt_out?.url;
  if (formUrl && c.state !== "form") {
    update(ctx.db, c.id, { state: "form", formUrl, toAddress: null, nextAt: null }, now);
    return "filling_form";
  }
  ctx.db.transaction((tx) => closeCase(ctx, tx, c, "unreachable", now));
  return "closed";
}

/** What a case does when its date comes and nothing was heard: remind, give notice, then close. */
async function chase(t: Turn, c: CaseRow, b: BrokerRow): Promise<boolean> {
  const { ctx, now } = t;
  const close = (outcome: Parameters<typeof closeCase>[3]) => {
    ctx.db.transaction((tx) => closeCase(ctx, tx, c, outcome, now));
    return true;
  };
  if (gone(ctx, c)) return close("deleted");
  if (!c.toAddress) return close(c.sent.includes("form_filed") ? "form_filed" : "unreachable");
  const f = about(ctx, c, nameFor(ctx, c.personId));
  if (c.sent.includes("form_failed") && !c.sent.includes("form_broken")) {
    return send(t, c, "form_broken", answerLetter(f, "form_broken"), { state: "answered" });
  }
  if (!c.sent.includes("reminder")) {
    const days = Math.round((now.getTime() - Date.parse(c.openedAt)) / DAY);
    return send(t, c, "reminder", reminderLetter(f, days, c.state !== "waiting"), { state: "reminded" });
  }
  const enforcer = lawful(ctx, t.person, b);
  if (enforcer && !c.sent.includes("final_notice")) {
    const by = inDays(now, NOTICE_DAYS);
    const notice = finalNotice(f, enforcer.regulator, by.slice(0, 10), c.sent.includes("refused"));
    return send(t, c, "final_notice", notice, { state: "final_notice", nextAt: by });
  }
  if (enforcer) complain(ctx, c, now);
  return close(c.sent.includes("refused") ? "refused" : "no_answer");
}

/** A listing the case was about came down, whatever the company wrote. */
function gone(ctx: Context, c: CaseRow) {
  if (!c.requestId) return false;
  const l = ctx.db
    .select({ status: listing.status })
    .from(removalRequest)
    .innerJoin(listing, eq(listing.id, removalRequest.listingId))
    .where(eq(removalRequest.id, c.requestId))
    .get();
  return l?.status === "removed";
}

/* The run -------------------------------------------------------------------------- */

const brokerOf = (ctx: Context, slug: string) => ctx.db.select().from(broker).where(eq(broker.slug, slug)).get()!;

const openCaseFor = (ctx: Context, m: MailRow) =>
  ctx.db
    .select()
    .from(privacyCase)
    .where(
      and(
        eq(privacyCase.personId, m.personId),
        eq(privacyCase.brokerSlug, m.brokerSlug),
        ne(privacyCase.state, "closed"),
      ),
    )
    .orderBy(desc(privacyCase.openedAt))
    .limit(1)
    .get();

async function readAll(t: Turn) {
  const { ctx } = t;
  const unread = ctx.db
    .select()
    .from(mailMessage)
    .where(
      and(
        eq(mailMessage.personId, t.person.id),
        eq(mailMessage.direction, "received"),
        isNotNull(mailMessage.readingSealed),
        isNull(mailMessage.action),
      ),
    )
    .orderBy(asc(mailMessage.at))
    .all();
  let read = 0;
  for (const m of unread) {
    const c = openCaseFor(ctx, m);
    const action = c ? await act(t, m, c, brokerOf(ctx, c.brokerSlug)) : "nothing";
    // Out of letters: this one and the rest keep their place for the next tick.
    if (action === null) {
      if (t.left <= 0) break;
      continue;
    }
    ctx.db.update(mailMessage).set({ action }).where(eq(mailMessage.id, m.id)).run();
    read++;
  }
  return read;
}

async function chaseAll(t: Turn) {
  const due = t.ctx.db
    .select()
    .from(privacyCase)
    .where(
      and(
        eq(privacyCase.personId, t.person.id),
        ne(privacyCase.state, "closed"),
        ne(privacyCase.state, "form"),
        lte(privacyCase.nextAt, t.now.toISOString()),
      ),
    )
    .orderBy(asc(privacyCase.nextAt))
    .all();
  for (const c of due) await chase(t, c, brokerOf(t.ctx, c.brokerSlug));
  return due.length;
}

/**
 * One tick of letters for everyone whose inbox can send: answers first, then
 * reminders, then first letters with what's left of the hour's share.
 */
export async function runLetters(ctx: Context, now = new Date(), deps: LetterDeps = {}) {
  const result = { read: 0, followUps: 0, sent: 0, failed: 0, unreachable: 0 };
  if (!autopilotOn(ctx)) return result;
  for (const p of letterWriters(ctx)) {
    const t: Turn = { ctx, now, deps, person: p, left: letterBudget(ctx, p.id, now), sent: 0 };
    result.read += await readAll(t);
    await chaseAll(t);
    result.followUps += t.sent;
    if (t.left <= 0) continue;
    const first = await sendFirstLetters(ctx, p, t.left, now, deps);
    result.sent += first.sent;
    result.failed += first.failed;
    result.unreachable += first.unreachable;
  }
  return result;
}

/* Forms ----------------------------------------------------------------------------- */

/** How a company's form went, from the agent's report. Its case moves on by itself; nobody gets a task. */
export function noteFormResult(
  ctx: Context,
  tx: Tx,
  req: typeof removalRequest.$inferSelect,
  b: BrokerRow,
  result: string,
  now: Date,
) {
  const existing = tx
    .select()
    .from(privacyCase)
    .where(
      and(eq(privacyCase.personId, req.personId), eq(privacyCase.brokerSlug, b.slug), ne(privacyCase.state, "closed")),
    )
    .orderBy(desc(privacyCase.openedAt))
    .limit(1)
    .get();
  const c =
    existing ??
    tx
      .select()
      .from(privacyCase)
      .where(
        eq(
          privacyCase.id,
          openCase(
            tx,
            { personId: req.personId, brokerSlug: b.slug, ref: formRef(req.id), requestId: req.id, state: "form" },
            now,
          ),
        ),
      )
      .get()!;
  if (result === "submitted" || result === "awaiting_confirmation") {
    const p = tx.select().from(person).where(eq(person.id, req.personId)).get()!;
    const days = answerDaysFor(p.jurisdiction, req.legalBasis === "state_law");
    // The form's own request is the one a confirmation link belongs to.
    update(
      tx,
      c.id,
      { state: "received", requestId: req.id, sent: [...c.sent, "form_filed"], nextAt: inDays(now, days) },
      now,
    );
    return;
  }
  if (result === "refused") return closeCase(ctx, tx, c, "refused", now);
  const tries = c.sent.filter((s) => s === "form_try").length + 1;
  if (c.toAddress) {
    // They have an address, so the next letter says their form didn't work.
    update(tx, c.id, { state: "answered", sent: [...c.sent, "form_failed"], nextAt: now.toISOString() }, now);
  } else if (tries >= MAX_FORM_TRIES) closeCase(ctx, tx, c, "unreachable", now);
  else update(tx, c.id, { state: "form", sent: [...c.sent, "form_try"], nextAt: inDays(now, FORM_RETRY_DAYS) }, now);
}

/** Whether an opt-out an agent files is a company's form, a step of its case. */
export const isFormOfCase = (tx: Tx, req: Pick<CaseRow, "personId" | "brokerSlug">, b: BrokerRow) =>
  isCompany(b) ||
  Boolean(
    tx
      .select({ id: privacyCase.id })
      .from(privacyCase)
      .where(
        and(
          eq(privacyCase.personId, req.personId),
          eq(privacyCase.brokerSlug, req.brokerSlug),
          eq(privacyCase.state, "form"),
        ),
      )
      .limit(1)
      .get(),
  );

/** A company's emailed link couldn't be opened: its case says so in the next letter. */
export function linkFailed(tx: Tx, requestId: string, stamp: string) {
  const c = tx
    .select()
    .from(privacyCase)
    .where(and(eq(privacyCase.requestId, requestId), ne(privacyCase.state, "closed")))
    .get();
  if (c) update(tx, c.id, { sent: [...c.sent, "form_failed"], nextAt: stamp }, new Date(stamp));
}

/** A form has no letter to print a reference in; its request's own id serves. */
const formRef = (requestId: string) => `BB-${requestId.slice(-8).toUpperCase()}`;

/** Cases whose next step is their form, for the job queue (company-forms.ts). */
export const formCases = (ctx: Context, personId: string, now: Date) =>
  ctx.db
    .select()
    .from(privacyCase)
    .where(and(eq(privacyCase.personId, personId), eq(privacyCase.state, "form")))
    .all()
    .filter((c) => !c.nextAt || c.nextAt <= now.toISOString());

/** How many requests stand where: by outcome once closed, by state before. */
export function caseCounts(ctx: Context, personId?: string) {
  const rows = ctx.db
    .select({ state: privacyCase.state, outcome: privacyCase.outcome })
    .from(privacyCase)
    .where(personId ? eq(privacyCase.personId, personId) : undefined)
    .all();
  const by: Record<string, number> = {};
  for (const r of rows) {
    const key = r.outcome ?? r.state;
    by[key] = (by[key] ?? 0) + 1;
  }
  return { total: rows.length, by };
}
