import { and, eq, gt, sql } from "drizzle-orm";
import { autopilotOn } from "./autopilot";
import { chosenCompanies, companyOf } from "./companies";
import type { Context } from "./context";
import { broker, removalRequest } from "./db/schema";
import { formCases } from "./follow-ups";
import { type BrokerRow, DAY, HOUR, leaseCutoff, RETRY_AFTER_HOURS, searchablePeople } from "./job-common";
import { askNow, latestCases } from "./letters";
import type { OptOutCandidate } from "./optouts";

/**
 * Companies that only take requests on their own form, as opt-out jobs for an
 * agent: the ones on the list with no address, and any that answered a letter
 * with "use our form". They come after the catalog's opt-outs, which are about
 * pages people can see, and FORMS_PER_DAY keeps what they cost in check.
 */
export const FORMS_PER_DAY = 5;

/** A company's row with its form as the way in, whatever its entry says. */
const withForm = (b: BrokerRow, url: string): BrokerRow => {
  const optOut = b.entry.opt_out as Record<string, unknown>;
  return { ...b, entry: { ...b.entry, opt_out: { ...optOut, method: "form", url } } };
};

export function dueCompanyForms(ctx: Context, opts: { personId?: string }, now: Date): OptOutCandidate[] {
  if (!autopilotOn(ctx)) return [];
  const out: OptOutCandidate[] = [];
  for (const p of searchablePeople(ctx, opts.personId).ready) {
    const room = FORMS_PER_DAY - formsSince(ctx, p.id, new Date(now.getTime() - DAY));
    if (room <= 0) continue;
    const cases = latestCases(ctx, p.id);
    const due: OptOutCandidate[] = [];
    for (const c of formCases(ctx, p.id, now)) {
      const b = ctx.db.select().from(broker).where(eq(broker.slug, c.brokerSlug)).get();
      if (b && c.formUrl) due.push({ kind: "optout", personId: p.id, broker: withForm(b, c.formUrl) });
    }
    for (const b of chosenCompanies(ctx, p.jurisdiction)) {
      const { email, page } = companyOf(b);
      if (!email && page && askNow(cases.get(b.slug), now)) {
        due.push({ kind: "optout", personId: p.id, broker: withForm(b, page) });
      }
    }
    out.push(...due.filter((c) => !triedLately(ctx, p.id, c.broker.slug, now)).slice(0, room));
  }
  return out;
}

const formsSince = (ctx: Context, personId: string, since: Date) =>
  ctx.db
    .select({ n: sql<number>`count(*)` })
    .from(removalRequest)
    .innerJoin(broker, eq(broker.slug, removalRequest.brokerSlug))
    .where(
      and(
        eq(removalRequest.personId, personId),
        eq(removalRequest.method, "form"),
        eq(broker.inCatalog, false),
        gt(removalRequest.issuedAt, since.toISOString()),
      ),
    )
    .get()!.n;

/** Handed out and not reported yet, or tried within the last day. */
function triedLately(ctx: Context, personId: string, slug: string, now: Date) {
  const last = ctx.db
    .select()
    .from(removalRequest)
    .where(
      and(
        eq(removalRequest.personId, personId),
        eq(removalRequest.brokerSlug, slug),
        eq(removalRequest.method, "form"),
      ),
    )
    .orderBy(sql`${removalRequest.issuedAt} desc`)
    .limit(1)
    .get();
  if (!last) return false;
  if (!last.finishedAt) return last.issuedAt > leaseCutoff(now);
  return Date.parse(last.finishedAt) + RETRY_AFTER_HOURS * HOUR > now.getTime();
}
