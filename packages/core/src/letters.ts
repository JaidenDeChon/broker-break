import { resolve4, resolveMx } from "node:dns/promises";
import { and, desc, eq, gt, isNotNull, isNull, sql } from "drizzle-orm";
import { audit } from "./audit";
import { autopilotOn } from "./autopilot";
import {
  ACCOUNT_VERSION,
  ASK_AGAIN_DAYS,
  chosenCompanies,
  companyOf,
  isCompany,
  onlyAbroad,
  refreshRegistry,
  syncCompanies,
} from "./companies";
import type { Context } from "./context";
import type { Tx } from "./db";
import { broker, type CaseOutcome, listing, mailMessage, privacyCase, removalRequest, scan } from "./db/schema";
import { type MailSender, type OutgoingMail, smtpSender } from "./email-optouts";
import { keepEmail, newMessageId, recordMailSend } from "./email-threads";
import { newId } from "./ids";
import { type BrokerRow, DAY, entryOf, HOUR, identifiersFor, RETRY_AFTER_HOURS, searchablePeople } from "./job-common";
import { enforcementOf } from "./jurisdictions";
import {
  accountLetter,
  firstLetter,
  type Letter,
  type LetterFacts,
  type LetterFields,
  nativeFirstLetter,
} from "./letter-text";
import { type AddressDeps, letterRoute } from "./mail-aliases";
import { type MailFailure, mailFailure } from "./mail-failures";
import { accountLetterTargets, accountLetterText } from "./once-steps";
import { fieldsFor, legalFor } from "./optouts";
import { getMailbox, getOptOutEmail } from "./people";
import { EEA, placeOf } from "./places";

/**
 * Letters to companies, sent by the app itself from each person's own inbox
 * while Broker Break is switched on. Nobody is asked about any of them: the
 * setup choices say who gets one and what it may hold, and every letter shows
 * on the Email page and its company's record.
 *
 * Who is written to, in this order: companies on the list with an address
 * (companies.ts), carriers and platforms the person said they use
 * (once-steps.ts), and catalog sites that keep turning the agent away but
 * take mail. Each gets one letter, and again after ASK_AGAIN_DAYS, since
 * companies collect again. Companies that share an address share a letter.
 *
 * Pace: LETTERS_PER_TICK an hour and LETTERS_PER_DAY a day from one inbox,
 * follow-ups included, so a provider never sees a mail blast.
 */

export const LETTERS_PER_DAY = 40;
export const LETTERS_PER_TICK = 5;
/** Failed sends in a row, for reasons in the inbox and not the company, before the rest wait for the next tick. */
export const MAX_FAILED_SENDS = 3;
/** Days a company gets to answer when no law sets it. */
export const DEFAULT_ANSWER_DAYS = 30;
/** Searches in a row a site turned away before it gets a letter instead. */
const BLOCKED_SEARCHES = 3;

const REF_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const REF_LENGTH = 8;
export const REF_PATTERN = /\bBB-[0-9A-HJKMNP-TV-Z]{8}\b/g;

/** Printed in letters, so it says nothing about the person: BB-7K2M9Q4X. */
function newRef(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(REF_LENGTH));
  return `BB-${[...bytes].map((b) => REF_ALPHABET[b % REF_ALPHABET.length]).join("")}`;
}

export type CaseRow = typeof privacyCase.$inferSelect;

export interface LetterDeps extends AddressDeps {
  send?: MailSender;
  /** Whether a mail domain takes mail at all; tests pass a stand-in for DNS. */
  takesMail?: (domain: string) => Promise<boolean>;
}

/* Sending one ----------------------------------------------------------------- */

export interface Outgoing {
  personId: string;
  brokerSlug: string;
  requestId: string | null;
  to: string;
  letter: Letter;
  inReplyTo?: string;
  references?: string[];
  attachments?: OutgoingMail["attachments"];
}

/** Sends one letter, from and to the addresses the person chose for that company, and keeps a copy for the Email page. */
export async function sendLetter(
  ctx: Context,
  o: Outgoing,
  now: Date,
  deps: LetterDeps = {},
): Promise<{ failure: MailFailure | null }> {
  const box = getMailbox(ctx, o.personId);
  if (!box?.send) return { failure: mailFailure(undefined) };
  let mail: OutgoingMail;
  try {
    const route = await letterRoute(ctx, o.personId, o.brokerSlug, o.to, deps);
    mail = {
      from: route.from,
      to: route.to,
      replyTo: route.replyTo,
      ...o.letter,
      messageId: newMessageId(route.from),
      ...(o.inReplyTo ? { inReplyTo: o.inReplyTo, references: o.references } : {}),
      ...(o.attachments ? { attachments: o.attachments } : {}),
    };
    await (deps.send ?? smtpSender)(box, mail);
  } catch (e) {
    const failure = mailFailure(e);
    recordMailSend(ctx, o.personId, now, failure.badAddress ? null : failure);
    return { failure };
  }
  recordMailSend(ctx, o.personId, now, null);
  keepEmail(ctx, ctx.db, {
    personId: o.personId,
    brokerSlug: o.brokerSlug,
    requestId: o.requestId,
    direction: "sent",
    at: now.toISOString(),
    messageId: mail.messageId,
    from: mail.from,
    // The company's own address: a relay it went through is no use for the next letter.
    to: o.to,
    subject: mail.subject,
    body: mail.text,
  });
  return { failure: null };
}

/** How many more letters may go from a person's inbox now. */
export function letterBudget(ctx: Context, personId: string, now: Date): number {
  const since = new Date(now.getTime() - DAY).toISOString();
  const sent = ctx.db
    .select({ n: sql<number>`count(*)` })
    .from(mailMessage)
    .where(and(eq(mailMessage.personId, personId), eq(mailMessage.direction, "sent"), gt(mailMessage.at, since)))
    .get()!.n;
  return Math.max(0, Math.min(LETTERS_PER_TICK, LETTERS_PER_DAY - sent));
}

const noSuchRecord = (e: unknown) => ["ENOTFOUND", "ENODATA"].includes((e as NodeJS.ErrnoException).code ?? "");

/** False only when DNS says for certain that nothing takes mail there. A lookup that fails counts as yes. */
export async function domainTakesMail(domain: string): Promise<boolean> {
  try {
    // A lone "." is a domain's way of saying it takes no mail (RFC 7505).
    return (await resolveMx(domain)).some((r) => r.exchange && r.exchange !== ".");
  } catch (e) {
    if (!noSuchRecord(e)) return true;
  }
  // Without a mail record, mail goes to the domain's own server, when it has one.
  return resolve4(domain).then(
    () => true,
    (e) => !noSuchRecord(e),
  );
}

/* Cases ------------------------------------------------------------------------ */

export const answerDaysFor = (jurisdiction: string, legal: boolean) =>
  (legal && enforcementOf(jurisdiction)?.answerDays) || DEFAULT_ANSWER_DAYS;

export const inDays = (now: Date, days: number) => new Date(now.getTime() + days * DAY).toISOString();

/** Starts following a request to a company: replies, reminders and the rest go by its case (follow-ups.ts). */
export function openCase(
  tx: Tx,
  c: Pick<CaseRow, "personId" | "brokerSlug" | "ref"> & Partial<typeof privacyCase.$inferInsert>,
  now: Date,
): string {
  const id = newId("cas");
  const stamp = now.toISOString();
  tx.insert(privacyCase)
    .values({ ...c, id, openedAt: stamp, updatedAt: stamp })
    .run();
  return id;
}

export function closeCase(
  ctx: Context,
  tx: Tx,
  c: Pick<CaseRow, "id" | "brokerSlug">,
  outcome: CaseOutcome,
  now: Date,
) {
  const stamp = now.toISOString();
  tx.update(privacyCase)
    .set({ state: "closed", outcome, closedAt: stamp, nextAt: null, updatedAt: stamp })
    .where(eq(privacyCase.id, c.id))
    .run();
  audit(tx, ctx.actor, "case.close", "privacy_case", c.id, { broker: c.brokerSlug, outcome });
}

export const newCaseRef = newRef;

/** Each company's newest case for a person, companies that shared a letter included. */
export function latestCases(ctx: Context, personId: string): Map<string, CaseRow> {
  const out = new Map<string, CaseRow>();
  for (const c of ctx.db
    .select()
    .from(privacyCase)
    .where(eq(privacyCase.personId, personId))
    .orderBy(desc(privacyCase.openedAt))
    .all()) {
    for (const slug of [c.brokerSlug, ...c.alsoFor]) if (!out.has(slug)) out.set(slug, c);
  }
  return out;
}

/** Whether a company may be asked now: never before, or long enough ago. */
export const askNow = (c: CaseRow | undefined, now: Date) =>
  !c || (c.state === "closed" && Date.parse(c.closedAt!) + ASK_AGAIN_DAYS * DAY <= now.getTime());

/* Who is due -------------------------------------------------------------------- */

interface LetterTarget {
  broker: BrokerRow;
  /** Others at the same address. */
  also: BrokerRow[];
  email: string;
  /** For a carrier or platform: the letter's own body, which keeps the account. */
  account?: string;
}
type Person = ReturnType<typeof searchablePeople>["ready"][number];

/** A broker row for a carrier or platform, so its letters have a home like any other's. */
function accountRow(ctx: Context, t: ReturnType<typeof accountLetterTargets>[number]): BrokerRow {
  const slug = `acct-${t.key.replace(/[^a-z0-9]+/g, "-")}`;
  const row = {
    slug,
    name: t.name,
    domain: t.email.split("@")[1]!.toLowerCase(),
    category: "marketing",
    tier: 3,
    optOutMethod: "email" as const,
    recheckDays: ASK_AGAIN_DAYS,
    catalogVersion: ACCOUNT_VERSION,
    inCatalog: false,
    entry: { opt_out: { method: "email", email: t.email, needs: [], steps: [], legal_basis: "voluntary" } },
  };
  ctx.db
    .insert(broker)
    .values(row)
    .onConflictDoUpdate({ target: broker.slug, set: { name: row.name, entry: row.entry } })
    .run();
  return ctx.db.select().from(broker).where(eq(broker.slug, slug)).get()!;
}

/** Catalog sites that turned the agent's last searches away and take mail: a letter asks for what a search couldn't find. */
function blockedSites(ctx: Context, p: Person): BrokerRow[] {
  return ctx.db
    .select()
    .from(broker)
    .where(eq(broker.inCatalog, true))
    .all()
    .filter((b) => {
      const e = entryOf(b);
      if (!e.search || !e.opt_out.email) return false;
      const last = ctx.db
        .select({ result: scan.result })
        .from(scan)
        .where(and(eq(scan.personId, p.id), eq(scan.brokerSlug, b.slug), isNotNull(scan.finishedAt)))
        .orderBy(desc(scan.finishedAt))
        .limit(BLOCKED_SEARCHES)
        .all();
      if (last.length < BLOCKED_SEARCHES || last.some((s) => s.result !== "blocked")) return false;
      // A listing there is filed for on its own.
      return !ctx.db
        .select({ id: listing.id })
        .from(listing)
        .where(and(eq(listing.personId, p.id), eq(listing.brokerSlug, b.slug)))
        .limit(1)
        .get();
    });
}

/** A first letter: in the company's language too, when it only deals with people of the person's own country. */
export function firstLetterTo(b: BrokerRow, home: string, facts: LetterFacts) {
  const place = isCompany(b) && onlyAbroad(companyOf(b)) ? placeOf(home) : undefined;
  if (!place?.language) return firstLetter(facts);
  return nativeFirstLetter(facts, place.language, place.eea ? [home, EEA] : [home]);
}

/** Everyone a person's next letters go to, in order. */
export function dueLetters(ctx: Context, p: Person, now: Date): LetterTarget[] {
  const cases = latestCases(ctx, p.id);
  const written = new Set(
    [...cases.values()].filter((c) => !askNow(c, now) && c.toAddress).map((c) => c.toAddress!.toLowerCase()),
  );
  const byAddress = new Map<string, LetterTarget>();
  const add = (b: BrokerRow, email: string, account?: string) => {
    const key = email.toLowerCase();
    if (!askNow(cases.get(b.slug), now) || written.has(key) || recentlyFailed(ctx, p.id, b.slug, now)) return;
    const same = byAddress.get(key);
    // An account's letter says something else, so it never shares one.
    if (same && !account && !same.account) same.also.push(b);
    else if (!same) byAddress.set(key, { broker: b, also: [], email: key, ...(account ? { account } : {}) });
  };
  for (const b of chosenCompanies(ctx, p.jurisdiction)) {
    const { email } = companyOf(b);
    if (email) add(b, email);
  }
  for (const t of accountLetterTargets(ctx, p.id)) add(accountRow(ctx, t), t.email, accountLetterText(t.kind, t.name));
  for (const b of blockedSites(ctx, p)) add(b, entryOf(b).opt_out.email!);
  return [...byAddress.values()];
}

/** A letter that couldn't be sent waits a day, like any failed opt-out. */
function recentlyFailed(ctx: Context, personId: string, slug: string, now: Date) {
  const last = ctx.db
    .select()
    .from(removalRequest)
    .where(
      and(eq(removalRequest.personId, personId), eq(removalRequest.brokerSlug, slug), isNull(removalRequest.listingId)),
    )
    .orderBy(desc(removalRequest.issuedAt))
    .limit(1)
    .get();
  if (!last) return false;
  // Unfinished: it was going out when the app stopped, so it may have arrived.
  if (!last.finishedAt) return Date.parse(last.issuedAt) + ASK_AGAIN_DAYS * DAY > now.getTime();
  return last.result === "error" && Date.parse(last.finishedAt) + RETRY_AFTER_HOURS * HOUR > now.getTime();
}

/** Every address of the person's a company may know them by. */
export const knownEmails = (ctx: Context, personId: string): string[] => [
  ...new Set(
    identifiersFor(ctx, personId)
      .filter((i) => i.kind === "email")
      .map((i) => i.value.toLowerCase()),
  ),
];

/** What a first letter gives: names, where the person lives (no street) and every email address on file. */
export function letterFields(ctx: Context, personId: string): LetterFields {
  const emails = knownEmails(ctx, personId);
  return {
    ...fieldsFor(identifiersFor(ctx, personId), ["name", "alias", "city"], {}),
    ...(emails.length ? { email: emails } : {}),
  };
}

/* The run ------------------------------------------------------------------------ */

/** Sends one person's due first letters, up to `budget`. */
export async function sendFirstLetters(ctx: Context, p: Person, budget: number, now: Date, deps: LetterDeps = {}) {
  const result = { sent: 0, failed: 0, unreachable: 0 };
  const takesMail = deps.takesMail ?? domainTakesMail;
  let failures = 0;
  for (const t of dueLetters(ctx, p, now)) {
    if (result.sent >= budget || failures >= MAX_FAILED_SENDS || !autopilotOn(ctx)) break;
    const legal = legalFor(ctx, p.id, entryOf(t.broker));
    const base = { personId: p.id, brokerSlug: t.broker.slug, alsoFor: t.also.map((b) => b.slug) };
    if (!(await takesMail(t.email.split("@")[1]!))) {
      ctx.db.transaction((tx) => noAddress(ctx, tx, { ...base, ref: newRef(), toAddress: t.email }, t.broker, now));
      result.unreachable++;
      continue;
    }
    const ref = newRef();
    const facts = {
      company: t.broker.name,
      also: t.also.map((b) => b.name),
      fields: letterFields(ctx, p.id),
      ref,
      subject: (t.broker.entry as { company?: { subject?: string } }).company?.subject,
      legal: legal.legal,
    };
    const letter = t.account ? accountLetter(facts, t.account) : firstLetterTo(t.broker, p.jurisdiction, facts);
    // Recorded before it goes, so a crash halfway never sends it twice.
    const requestId = newId("opt");
    ctx.db
      .insert(removalRequest)
      .values({
        id: requestId,
        personId: p.id,
        brokerSlug: t.broker.slug,
        method: "email",
        agent: ctx.actor,
        issuedAt: now.toISOString(),
        legalBasis: legal.basis,
      })
      .run();
    const { failure } = await sendLetter(
      ctx,
      { personId: p.id, brokerSlug: t.broker.slug, requestId, to: t.email, letter },
      now,
      deps,
    );
    const stamp = now.toISOString();
    ctx.db.transaction((tx) => {
      tx.update(removalRequest)
        .set({ finishedAt: stamp, result: failure ? "error" : "submitted", ...(failure ? {} : { submittedAt: stamp }) })
        .where(eq(removalRequest.id, requestId))
        .run();
      if (failure?.badAddress) noAddress(ctx, tx, { ...base, ref, toAddress: t.email, requestId }, t.broker, now);
      else if (!failure) {
        const days = answerDaysFor(p.jurisdiction, Boolean(legal.legal));
        openCase(tx, { ...base, ref, toAddress: t.email, requestId, nextAt: inDays(now, days) }, now);
      }
      audit(tx, ctx.actor, "letter.first", "removal_request", requestId, {
        broker: t.broker.slug,
        also: t.also.length,
        result: failure ? failure.code : "sent",
      });
    });
    if (failure && !failure.badAddress) {
      failures++;
      result.failed++;
      // Nothing about the next letter would go better.
      if (!failure.retry) break;
    } else if (!failure) {
      failures = 0;
      result.sent++;
    }
  }
  return result;
}

/** An address that takes no mail: their form is next, or nothing works and that's on record. */
function noAddress(
  ctx: Context,
  tx: Tx,
  c: Pick<CaseRow, "personId" | "brokerSlug" | "ref" | "alsoFor"> & { toAddress: string; requestId?: string },
  b: BrokerRow,
  now: Date,
) {
  const formUrl = entryOf(b).opt_out.url;
  const id = openCase(tx, { ...c, toAddress: null, ...(formUrl ? { state: "form", formUrl } : {}) }, now);
  if (!formUrl) closeCase(ctx, tx, { id, brokerSlug: c.brokerSlug }, "unreachable", now);
}

/** Keeps the company list current. Part of every tick; does nothing while Broker Break isn't switched on. */
export async function keepCompanies(ctx: Context, now = new Date(), fetcher?: typeof fetch) {
  const refreshed = await refreshRegistry(ctx, now, fetcher);
  const synced = syncCompanies(ctx);
  return { refreshed, synced };
}

/** People whose inbox can send letters. */
export const letterWriters = (ctx: Context) =>
  searchablePeople(ctx).ready.filter((p) => getMailbox(ctx, p.id)?.send && getOptOutEmail(ctx, p.id));
