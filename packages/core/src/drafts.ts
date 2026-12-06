import { eq } from "drizzle-orm";
import { stringify } from "yaml";
import { type BrokerEntry, brokerSchema } from "./catalog/schema";
import { LOCAL_DRAFT_VERSION, OFF_CATALOG_VERSION, reopenAsMatchReview } from "./catalog/sync";
import type { Context } from "./context";
import type { Tx } from "./db";
import { broker } from "./db/schema";
import { PdError } from "./errors";
import { addTask, onDomain, siteOf } from "./job-common";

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
  };
}

/** What a drafted opt-out may hand an agent: no more than the site already shows, plus the opt-out alias. */
const DRAFT_NEEDS = ["name", "listing_url", "optout_email"] as const;
const host = (url: string) => new URL(url).hostname.replace(/^www\./, "");
const bad = (message: string) => new PdError("invalid_report", message);

/**
 * Builds and checks the full entry. Only the fields below are taken from the
 * agent; policy fields (legal basis, who it honors) are fixed, and there are
 * no steps, notes or match hints, which would reach later jobs unseen. The
 * search page, opt-out page and opt-out address must all be on the site
 * itself. Errors name the field, never the value.
 */
export function checkDraft(site: { slug: string; domain: string }, raw: DraftReport["entry"]): BrokerEntry {
  if (!raw || typeof raw !== "object") throw bad('A "found" draft needs an entry.');
  const o = (raw.opt_out ?? {}) as Record<string, unknown>;
  const needs = Array.isArray(o.needs) ? o.needs : [];
  const parsed = brokerSchema.safeParse({
    slug: site.slug,
    name: String(raw.name ?? "")
      .replace(/[^\p{L}\p{N} .&'-]+/gu, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 60),
    domain: site.domain,
    category: raw.category,
    tier: 3,
    ...(raw.search
      ? { search: { url: raw.search.url, by: raw.search.by, requires_account: raw.search.requires_account } }
      : {}),
    opt_out: {
      method: o.method,
      ...(o.url !== undefined ? { url: o.url } : {}),
      ...(o.email !== undefined ? { email: o.email } : {}),
      // Anything else a form asks for comes to a person as a step.
      needs: needs.filter((n): n is (typeof DRAFT_NEEDS)[number] => (DRAFT_NEEDS as readonly unknown[]).includes(n)),
      needs_email_confirm: o.needs_email_confirm === true,
      needs_id: o.needs_id === true,
      captcha: o.captcha === true,
      legal_basis: "voluntary",
      honors: "everyone",
    },
    recheck_days: raw.recheck_days ?? 30,
    sources: [{ title: "Drafted by an agent from the site's own pages", url: `https://${site.domain}/` }],
  });
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map((i) => i.path.join(".") || "entry"))];
    throw new PdError("invalid_report", `The draft isn't a valid entry. Check: ${fields.join(", ")}.`, { fields });
  }
  const entry = parsed.data;
  if (!["form", "email"].includes(entry.opt_out.method)) {
    throw bad(
      "Drafts cover form and email opt-outs; report not_found for sites that only take mail, calls or accounts.",
    );
  }
  if (entry.search) {
    const template = entry.search.url.replace(/\{\w+\}/g, "x");
    if (!URL.canParse(template) || new URL(template).protocol !== "https:" || !onDomain(host(template), site.domain)) {
      throw bad(`The search URL has to be an https page on ${site.domain}.`);
    }
    // A search URL is a template: without placeholders it would be a fixed page, maybe someone's listing.
    if (!/\{\w+\}/.test(entry.search.url))
      throw bad("The search URL needs {placeholders} where the name or city goes.");
  }
  const url = entry.opt_out.url;
  if (url && (new URL(url).protocol !== "https:" || !onDomain(host(url), site.domain))) {
    throw bad(`The opt-out page has to be an https page on ${site.domain}.`);
  }
  const email = entry.opt_out.email;
  if (email && !onDomain(email.split("@")[1]!.toLowerCase(), site.domain)) {
    throw bad(`The opt-out address has to be at ${site.domain}.`);
  }
  return entry;
}

/** What the person reads before saying yes: the exact page or address personal details would go to. */
function reviewNotes(entry: BrokerEntry): string {
  const o = entry.opt_out;
  const where = o.url ? ` at ${o.url}` : o.email ? ` to ${o.email}` : "";
  const sends = [
    "the listing's link",
    ...o.needs.filter((n) => n !== "listing_url").map((n) => n.replaceAll("_", " ")),
  ];
  const extras = [
    o.needs_id ? "it wants an ID (you'd be asked each time)" : "",
    o.needs_email_confirm ? "it emails a link to confirm" : "",
    o.captcha ? "it has a CAPTCHA" : "",
  ].filter(Boolean);
  const search = entry.search
    ? entry.search.requires_account
      ? "Searching it needs an account, so agents won't search it."
      : `Agents would also search it by ${entry.search.by.join(" and ")} for each person.`
    : "It can't be searched, so agents opt out only of pages already found.";
  return `An agent drafted how to opt out of ${entry.domain}: by ${o.method}${where}. Agents would send ${sends.join(", ")}.${extras.length ? ` Note: ${extras.join("; ")}.` : ""} ${search} Answer use only if that's the site's real opt-out; answer dont_use to keep handling it by hand.`;
}

/**
 * Stores a draft for a person to look at, and asks them. Until they say use,
 * it sits in the row's entry only: the site's name and details stay as found.
 */
export function saveDraft(tx: Tx, slug: string, entry: BrokerEntry, stamp: string): string {
  tx.update(broker)
    .set({ entry: entry as unknown as Record<string, unknown>, draftStatus: "pending", updatedAt: stamp })
    .where(eq(broker.slug, slug))
    .run();
  return addTask(tx, stamp, { kind: "draft_review", brokerSlug: slug, notes: reviewNotes(entry) });
}

/**
 * A person's answer to a draft. use: the site joins this machine's catalog,
 * so it's searched and opted out of like the rest (only where someone was
 * found, if it can't be searched), and open "not in the catalog" questions
 * become match reviews. dont_use: it stays a site handled by hand, and isn't
 * drafted again.
 */
export function answerDraft(tx: Tx, slug: string | null, use: boolean, stamp: string) {
  const b = slug ? tx.select().from(broker).where(eq(broker.slug, slug)).get() : undefined;
  if (b?.draftStatus !== "pending") return;
  if (!use) {
    tx.update(broker).set({ draftStatus: "rejected", updatedAt: stamp }).where(eq(broker.slug, b.slug)).run();
    return;
  }
  const entry = b.entry as unknown as BrokerEntry;
  tx.update(broker)
    .set({
      name: entry.name,
      category: entry.category,
      optOutMethod: entry.opt_out.method,
      needsEmailConfirm: entry.opt_out.needs_email_confirm,
      needsId: entry.opt_out.needs_id,
      recheckDays: entry.recheck_days,
      inCatalog: true,
      catalogVersion: LOCAL_DRAFT_VERSION,
      draftStatus: null,
      updatedAt: stamp,
    })
    .where(eq(broker.slug, b.slug))
    .run();
  reopenAsMatchReview(tx, b.slug, `${entry.name} now has an opt-out agents can use.`);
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
  // A file in brokers/ needs a slug of its own (the site's name without its suffix) and a real source.
  entry.slug = (siteOf(b.domain) ?? b.domain).split(".")[0]!.replace(/[^a-z0-9]+/g, "-");
  return `# Drafted by an agent; check every value on the live site, and cite where it came from.\n${stringify(entry)}`;
}
