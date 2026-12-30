import { and, asc, desc, eq, gte, lt } from "drizzle-orm";
import { audit, requirePerson } from "./audit";
import { companyOf, isCompany } from "./companies";
import type { Context } from "./context";
import { broker, mailMessage, person, privacyCase } from "./db/schema";
import { PdError } from "./errors";
import { nameFor, TAUGHT_RULES_KEY } from "./follow-ups";
import { type BrokerRow, entryOf } from "./job-common";
import { enforcementOf, privacyLawOf, requireHome } from "./jurisdictions";
import { firstLetter, type LetterFields } from "./letter-text";
import { type CaseRow, firstLetterTo, latestCases, letterFields } from "./letters";
import { legalFor } from "./optouts";
import { listPeople } from "./people";
import { normalizeTaughtRule, type ReplyRule } from "./reply-reader";
import { getSetting, setSetting } from "./settings";

/**
 * What the letters did, for the dashboard and the CLI: every company, where
 * its request stands, and what was said when. A record to look at if someone
 * wants to; nothing in it waits for anyone.
 */

const MAX_TAUGHT_RULES = 100;
/** Sorts after every date: an open request has no end. */
const NEVER = "9999";

/** A company's own page, for a link next to its name. */
const pageOf = (b: BrokerRow) => (isCompany(b) ? (companyOf(b).page ?? null) : (entryOf(b).opt_out?.url ?? null));

const caseView = (c: CaseRow, b: BrokerRow) => ({
  id: c.id,
  personId: c.personId,
  broker: c.brokerSlug,
  company: b.name,
  domain: b.domain,
  kind: isCompany(b) ? companyOf(b).kind : null,
  ref: c.ref,
  state: c.state,
  outcome: c.outcome,
  openedAt: c.openedAt,
  updatedAt: c.updatedAt,
  closedAt: c.closedAt,
  /** When the app does its next step by itself. */
  nextAt: c.nextAt,
  alsoFor: c.alsoFor.length,
  complaintReady: Boolean(c.complaintAt),
});
export type CaseView = ReturnType<typeof caseView>;

const rowsWith = (ctx: Context) =>
  ctx.db
    .select({ c: privacyCase, b: broker })
    .from(privacyCase)
    .innerJoin(broker, eq(broker.slug, privacyCase.brokerSlug));

/** Every request, the last one to move first. Holds nothing personal but whose it is. */
export function listCases(ctx: Context, opts: { personId?: string } = {}): CaseView[] {
  return rowsWith(ctx)
    .where(opts.personId ? eq(privacyCase.personId, opts.personId) : undefined)
    .orderBy(desc(privacyCase.updatedAt))
    .all()
    .map(({ c, b }) => caseView(c, b));
}

function requireCase(ctx: Context, id: string) {
  const row = rowsWith(ctx).where(eq(privacyCase.id, id)).get();
  if (!row) throw new PdError("case_not_found", "There's no request with that number.", { id });
  return row;
}

/** Letters and replies of one request: everything with the company from its first letter to the next request's. */
function mailOf(ctx: Context, c: CaseRow) {
  const next = ctx.db
    .select({ at: privacyCase.openedAt })
    .from(privacyCase)
    .where(
      and(
        eq(privacyCase.personId, c.personId),
        eq(privacyCase.brokerSlug, c.brokerSlug),
        gte(privacyCase.openedAt, c.closedAt ?? NEVER),
      ),
    )
    .orderBy(asc(privacyCase.openedAt))
    .limit(1)
    .get();
  return ctx.db
    .select()
    .from(mailMessage)
    .where(
      and(
        eq(mailMessage.personId, c.personId),
        eq(mailMessage.brokerSlug, c.brokerSlug),
        gte(mailMessage.at, c.openedAt),
        next ? lt(mailMessage.at, next.at) : undefined,
      ),
    )
    .orderBy(asc(mailMessage.at))
    .all();
}

/** One request: who it covers, each letter and reply by date, and what the app did about each. No mail text. */
export function getCase(ctx: Context, id: string) {
  const { c, b } = requireCase(ctx, id);
  const names = new Map(
    ctx.db
      .select({ slug: broker.slug, name: broker.name })
      .from(broker)
      .all()
      .map((r) => [r.slug, r.name]),
  );
  return {
    ...caseView(c, b),
    companies: [c.brokerSlug, ...c.alsoFor].map((slug) => names.get(slug) ?? slug),
    address: c.toAddress,
    page: c.formUrl ?? pageOf(b),
    /** Letters after the first, by kind. */
    letters: c.sent,
    history: mailOf(ctx, c).map((m) => ({
      at: m.at,
      from: m.direction === "sent" ? ("you" as const) : ("company" as const),
      meaning: m.meaning,
      action: m.action,
    })),
  };
}

/* Complaints -------------------------------------------------------------------- */

const day = (iso: string) => iso.slice(0, 10);

/**
 * A complaint to the state's regulator, written from what happened and ready
 * to copy. The app never files one: a complaint can be a sworn statement, so
 * only the person can make it, if they ever want to.
 */
export function complaintFor(ctx: Context, id: string) {
  requirePerson(ctx.actor, "read a complaint");
  const { c, b } = requireCase(ctx, id);
  const p = ctx.db.select().from(person).where(eq(person.id, c.personId)).get()!;
  const enforcer = enforcementOf(p.jurisdiction);
  const law = legalFor(ctx, p.id, entryOf(b)).legal?.law;
  if (!c.complaintAt || !enforcer || !law) {
    throw new PdError("complaint_not_found", "There's no complaint for this request.", { id });
  }
  const mail = mailOf(ctx, c);
  const [first, ...later] = mail.filter((m) => m.direction === "sent");
  const replies = mail.filter((m) => m.direction === "received" && (m.signed || m.answersOurs));
  const lines = [
    `On ${day(first?.at ?? c.openedAt)} I asked ${b.name} (${b.domain}) by email to stop selling my personal data and to delete it, under the ${law}.`,
    later.length ? `I wrote again on ${later.map((m) => day(m.at)).join(", ")}.` : "",
    replies.length ? `They wrote back on ${replies.map((m) => day(m.at)).join(", ")}.` : "I have no reply from them.",
    c.outcome === "refused"
      ? "They turned the request down."
      : `As of ${day(c.complaintAt)} they haven't told me that they did what I asked.`,
    "I'm asking you to look into whether they handled my request as the law requires. I can send copies of the emails.",
  ];
  audit(ctx.db, ctx.actor, "complaint.read", "case", c.id);
  return {
    regulator: enforcer.regulator,
    page: enforcer.page,
    text: `About: ${b.name}, ${b.domain}\nMy reference: ${c.ref}\n\n${lines.filter(Boolean).join("\n\n")}\n\n${nameFor(ctx, p.id)}`,
  };
}

/* Letters to send by hand --------------------------------------------------------- */

const BLANKS: LetterFields = {
  name: "[your full name]",
  city: "[your city, and state or country]",
  email: "[every email address they may have]",
};

/** The first letter with blanks to fill in, for someone who isn't in the app, by the law of their state if it has one. */
export function blankLetter(jurisdiction: string) {
  const law = privacyLawOf(requireHome(jurisdiction));
  return firstLetter({
    company: "[the company's name]",
    fields: BLANKS,
    legal: law && { law: law.name, reason: law.reason },
  });
}

/** A person's own letter to one company, to send by hand or paste in a form that has room for it. */
export function letterFor(ctx: Context, personId: string, slug: string) {
  requirePerson(ctx.actor, "read a letter with someone's details");
  const p = listPeople(ctx).find((x) => x.id === personId);
  if (!p) throw new PdError("person_not_found", "There's no person with that number.", { id: personId });
  const b = ctx.db.select().from(broker).where(eq(broker.slug, slug)).get();
  if (!b) throw new PdError("broker_not_found", "There's no company with that name here.", { slug });
  audit(ctx.db, ctx.actor, "letter.read", "person", personId, { broker: slug });
  return {
    to: entryOf(b).opt_out?.email ?? null,
    ...firstLetterTo(b, p.jurisdiction, {
      company: b.name,
      fields: letterFields(ctx, personId),
      legal: legalFor(ctx, personId, entryOf(b)).legal,
      ref: latestCases(ctx, personId).get(slug)?.ref,
    }),
  };
}

/* Words people taught ---------------------------------------------------------------- */

export const taughtRules = (ctx: Context) => getSetting<ReplyRule[]>(ctx.db, TAUGHT_RULES_KEY) ?? [];

/** Teaches what a phrase in a reply means, from the next reply on. The same phrase taught again replaces its meaning. */
export function teachReply(ctx: Context, input: { meaning: string; phrase: string }): ReplyRule[] {
  requirePerson(ctx.actor, "teach what replies mean");
  const rule = normalizeTaughtRule(input);
  const next = [...taughtRules(ctx).filter((r) => r.phrase !== rule.phrase), rule];
  if (next.length > MAX_TAUGHT_RULES) {
    throw new PdError("too_many_rules", `That's ${MAX_TAUGHT_RULES} phrases. Remove one you don't need first.`);
  }
  return saveRules(ctx, next, "reply_rule.teach");
}

export function forgetReply(ctx: Context, phrase: string): ReplyRule[] {
  requirePerson(ctx.actor, "change what replies mean");
  return saveRules(
    ctx,
    taughtRules(ctx).filter((r) => r.phrase !== phrase),
    "reply_rule.forget",
  );
}

function saveRules(ctx: Context, rules: ReplyRule[], action: string) {
  setSetting(ctx.db, TAUGHT_RULES_KEY, rules);
  audit(ctx.db, ctx.actor, action, "settings", TAUGHT_RULES_KEY, { count: rules.length });
  return rules;
}
