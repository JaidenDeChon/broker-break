import { eq } from "drizzle-orm";
import { stringify } from "yaml";
import { type BrokerEntry, brokerSchema } from "./catalog/schema";
import { LOCAL_DRAFT_VERSION, OFF_CATALOG_VERSION, reopenAsMatchReview } from "./catalog/sync";
import type { Context } from "./context";
import type { Tx } from "./db";
import { broker } from "./db/schema";
import { PdError } from "./errors";
import { addTask, onDomain } from "./job-common";

/**
 * Drafts for sites outside the catalog. When a web search finds someone on a
 * site the catalog doesn't cover, an agent reads that site's own pages and
 * drafts a catalog entry: how to search it, and how to opt out. Agents use a
 * draft only after a person says so; then the site is searched and opted out
 * of like a catalog site, on this machine only. `pd brokers draft` prints it
 * as YAML for adding to the shared catalog.
 */

/** What an agent may report. The rest of the entry (slug, domain, tier, sources) is filled in here. */
export interface DraftReport {
  result: "found" | "not_found" | "blocked" | "error";
  entry?: {
    name: string;
    category: BrokerEntry["category"];
    search?: { url: string; by: string[]; requires_account?: boolean };
    opt_out: Record<string, unknown>;
    recheck_days?: number;
    notes?: string;
  };
}

/** Builds and checks the full entry. Errors name the field, never the value. */
export function checkDraft(site: { slug: string; domain: string }, raw: DraftReport["entry"]): BrokerEntry {
  if (!raw || typeof raw !== "object") throw new PdError("invalid_report", 'A "found" draft needs an entry.');
  const optOut = { ...(raw.opt_out ?? {}) };
  // Steps would let a draft send the agent anywhere; drafts use the general opt-out playbook.
  delete optOut.steps;
  const parsed = brokerSchema.safeParse({
    slug: site.slug,
    name: String(raw.name ?? "")
      .replace(/\p{C}+/gu, " ")
      .trim()
      .slice(0, 80),
    domain: site.domain,
    category: raw.category,
    tier: 3,
    ...(raw.search ? { search: raw.search } : {}),
    opt_out: optOut,
    recheck_days: raw.recheck_days ?? 30,
    sources: [{ title: "Drafted by an agent from the site's own pages", url: `https://${site.domain}/` }],
    ...(raw.notes ? { notes: String(raw.notes).slice(0, 500) } : {}),
  });
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map((i) => i.path.join(".") || "entry"))];
    throw new PdError("invalid_report", `The draft isn't a valid entry. Check: ${fields.join(", ")}.`, { fields });
  }
  const entry = parsed.data;
  if (entry.search) {
    const u = new URL(entry.search.url.replace(/\{\w+\}/g, "x"));
    if (u.protocol !== "https:" || !onDomain(u.hostname.replace(/^www\./, ""), site.domain)) {
      throw new PdError("invalid_report", `The search URL has to be an https page on ${site.domain}.`);
    }
    // A search URL is a template: without placeholders it would be a fixed page, maybe someone's listing.
    if (!/\{\w+\}/.test(entry.search.url)) {
      throw new PdError("invalid_report", "The search URL needs {placeholders} where the name or city goes.");
    }
  }
  if (entry.opt_out.url && new URL(entry.opt_out.url).protocol !== "https:") {
    throw new PdError("invalid_report", "The opt-out page has to be https.");
  }
  return entry;
}

/** What the person reads before saying yes. Hosts and field names only: no full URLs. */
function reviewNotes(entry: BrokerEntry): string {
  const o = entry.opt_out;
  const where = o.url
    ? ` on ${new URL(o.url).hostname}${onDomain(new URL(o.url).hostname.replace(/^www\./, ""), entry.domain) ? "" : " (a different site)"}`
    : o.email
      ? ` by email to an address at ${o.email.split("@")[1]}`
      : "";
  const asks = o.needs.length ? ` It asks for: ${o.needs.join(", ").replaceAll("_", " ")}.` : "";
  const extras = [
    o.needs_id ? "it wants an ID" : "",
    o.needs_email_confirm ? "it emails a link to confirm" : "",
    o.captcha ? "it has a CAPTCHA" : "",
  ].filter(Boolean);
  const search = entry.search
    ? entry.search.requires_account
      ? "Searching it needs an account, so agents won't search it."
      : `Agents would also search it by ${entry.search.by.join(" and ")} for everyone.`
    : "It can't be searched, so agents would file one opt-out per person.";
  return `An agent drafted how to opt out of ${entry.domain} (${entry.name}): ${o.method}${where}.${asks}${extras.length ? ` Note: ${extras.join(", ")}.` : ""} ${search} Answer use to let agents opt out there, or dont_use to keep handling it by hand. Only answer use if this looks like the site's real opt-out.`;
}

/** Stores a draft on the site's row and asks a person about it. Returns the task id. */
export function saveDraft(tx: Tx, slug: string, entry: BrokerEntry, stamp: string): string {
  tx.update(broker)
    .set({
      name: entry.name,
      category: entry.category,
      optOutMethod: entry.opt_out.method,
      needsEmailConfirm: entry.opt_out.needs_email_confirm,
      needsId: entry.opt_out.needs_id,
      recheckDays: entry.recheck_days,
      entry: entry as unknown as Record<string, unknown>,
      draftStatus: "pending",
      updatedAt: stamp,
    })
    .where(eq(broker.slug, slug))
    .run();
  return addTask(tx, stamp, { kind: "draft_review", brokerSlug: slug, notes: reviewNotes(entry) });
}

/**
 * A person's answer to a draft. use: the site joins this machine's catalog,
 * so it's searched and opted out of like the rest, and open "not in the
 * catalog" questions become match reviews. dont_use: it stays a site handled
 * by hand, and isn't drafted again.
 */
export function answerDraft(tx: Tx, slug: string | null, use: boolean, stamp: string) {
  const b = slug ? tx.select().from(broker).where(eq(broker.slug, slug)).get() : undefined;
  if (b?.draftStatus !== "pending") return;
  if (!use) {
    tx.update(broker).set({ draftStatus: "rejected", updatedAt: stamp }).where(eq(broker.slug, b.slug)).run();
    return;
  }
  tx.update(broker)
    .set({ inCatalog: true, catalogVersion: LOCAL_DRAFT_VERSION, draftStatus: null, updatedAt: stamp })
    .where(eq(broker.slug, b.slug))
    .run();
  reopenAsMatchReview(tx, b.slug, `${b.name} now has an opt-out agents can use.`);
}

/** A site's draft (pending or in use) as catalog YAML, for adding to brokers/ in a pull request. */
export function draftYaml(ctx: Context, slug: string): string {
  const b = ctx.db.select().from(broker).where(eq(broker.slug, slug)).get();
  const local =
    b &&
    (b.catalogVersion === LOCAL_DRAFT_VERSION ||
      (b.catalogVersion === OFF_CATALOG_VERSION && b.draftStatus === "pending"));
  if (!b || !local || !b.entry || !("opt_out" in b.entry)) {
    throw new PdError("no_draft", `No draft for ${slug}. pd brokers list shows sites and their drafts.`);
  }
  const entry = { ...(b.entry as unknown as BrokerEntry) };
  // A file in brokers/ needs a slug of its own and a real source.
  entry.slug = b.domain.replace(/\.[a-z]+$/, "").replace(/[^a-z0-9]+/g, "-");
  return `# Drafted by an agent; check every value on the live site, and cite where it came from.\n${stringify(entry)}`;
}
