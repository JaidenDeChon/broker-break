import { createHash } from "node:crypto";
import { and, eq, notInArray } from "drizzle-orm";
import bundled from "../data/companies.json";
import { audit, requirePerson } from "./audit";
import { autopilotOn } from "./autopilot";
import type { Context } from "./context";
import type { Tx } from "./db";
import { broker, mailMessage, person, privacyCase, removalRequest } from "./db/schema";
import { PdError } from "./errors";
import { type BrokerRow, DAY, entryOf, onDomain, siteOf } from "./job-common";
import { isAbroad } from "./places";
import { REQUEST_PLATFORMS } from "./reply-reader";
import { getSetting, setSetting } from "./settings";

/**
 * The companies letters go to: every data broker on the California, Oregon
 * and Texas registries, and companies on no registry that sell personal data.
 * Most have no page to search, so an agent has nothing to look for there; the
 * app asks each one in writing to delete and stop selling (letters.ts), or an
 * agent fills in its form when it publishes no address.
 *
 * They live in the broker table as rows of their own (COMPANY_VERSION, not in
 * the catalog), so requests, emails and history work as for any broker. The
 * list ships in data/companies.json, rebuilt by scripts/companies/import.ts,
 * and California's registry is read again once a month while Broker Break is
 * switched on. A company the catalog already covers is left to the catalog.
 *
 * Adapted from f-ck_data_brokers (MIT), see THIRD_PARTY_NOTICES.md.
 */

export const COMPANY_KINDS = [
  "people-search",
  "public-records",
  "marketing",
  "advertising",
  "location",
  "health",
  "risk",
  "work-contacts",
  "phone-company",
  "other",
] as const;
export type CompanyKind = (typeof COMPANY_KINDS)[number];

export const COMPANY_KIND_LABELS: Record<CompanyKind, string> = {
  "people-search": "People search",
  "public-records": "Public and property records",
  marketing: "Marketing lists",
  advertising: "Online advertising",
  location: "Location data",
  health: "Health data",
  risk: "Fraud and identity checks",
  "work-contacts": "Work contact details",
  "phone-company": "Phone data",
  other: "Other data brokers",
};

/** Catalog categories, for reports and for laws that reach only some kinds of business. */
const CATEGORY: Record<CompanyKind, string> = {
  "people-search": "people_search",
  "public-records": "public_records",
  marketing: "marketing",
  advertising: "marketing",
  location: "marketing",
  health: "marketing",
  risk: "background_check",
  "work-contacts": "b2b",
  "phone-company": "marketing",
  other: "marketing",
};

/** One company, as data/companies.json lists it. */
export interface Company {
  /** Its registry numbers, like "ca-1000", or "more-..." for a company on no registry. The first never changes. */
  ids: string[];
  name: string;
  kind: CompanyKind;
  /** The domains it uses, its mail's included. Only mail from these counts as its own. */
  domains: string[];
  email?: string;
  /** Its request form or privacy page. */
  page?: string;
  /** A subject line it asks for. */
  subject?: string;
  /** Set when it holds people of some US states only. Empty for a company that holds nobody in the US. */
  states?: string[];
  /** Places outside the US it is known to hold people of (places.ts). */
  places?: string[];
  /** Where a company on no registry was read about. */
  source?: string;
}

/** What a company's broker row holds: the fields every broker entry has, and the company itself. */
export interface CompanyEntry {
  company: Company;
  /** The list dropped it, or the catalog covers it now. Kept for its history only. */
  retired?: boolean;
}

/** catalog_version of these rows. A catalog sync leaves them alone. */
export const COMPANY_VERSION = "company-list";
/** catalog_version of the rows of carriers and platforms a person has an account with (letters.ts). */
export const ACCOUNT_VERSION = "account";
/** A company collects again after deleting, so it's asked again after this long. */
export const ASK_AGAIN_DAYS = 180;

export const isCompany = (b: Pick<BrokerRow, "catalogVersion">) => b.catalogVersion === COMPANY_VERSION;
/** A company's row keeps its list entry where a catalog site keeps its YAML. */
const companyEntryOf = (b: Pick<BrokerRow, "entry">) => b.entry as unknown as CompanyEntry;
export const companyOf = (b: BrokerRow) => companyEntryOf(b).company;
const isRetired = (b: BrokerRow) => Boolean(companyEntryOf(b).retired);
export const companySlug = (c: Pick<Company, "ids">) => `co-${c.ids[0]}`;
/** On a state's official registry of data brokers. */
export const isRegistered = (c: Pick<Company, "ids">) => c.ids.some((id) => /^(ca|or|tx)-/.test(id));

/** A company with nobody in the US. Only US states keep registries, so it can't be on one. */
export const onlyAbroad = (c: Pick<Company, "states">) => c.states?.length === 0;
/** Whether a company may hold someone who lives there. Outside the US that takes evidence, so nobody writes to hundreds of US companies for nothing. */
export const holdsPeopleOf = (c: Pick<Company, "states" | "places">, home: string) =>
  isAbroad(home) ? Boolean(c.places?.includes(home)) : !c.states || c.states.includes(home);

/** Mail and form hosts many companies share, so the domain says nothing about who it is. */
const SHARED = new Set([
  ...REQUEST_PLATFORMS,
  "gmail.com",
  "outlook.com",
  "hotmail.com",
  "yahoo.com",
  "google.com",
  "slack.com",
  "salesforce-sites.com",
  "termly.io",
  "saymine.io",
]);

/** The domains named by addresses and web pages, best first, without the shared ones. */
export function domainsOf(values: (string | undefined)[]): string[] {
  const hosts = values.map((v) => {
    if (!v) return null;
    if (v.includes("@") && !v.includes("/")) return siteOf(v.split("@")[1]!);
    return URL.canParse(v) ? siteOf(new URL(v).hostname) : null;
  });
  return [...new Set(hosts.filter((h): h is string => Boolean(h) && !SHARED.has(h!)))];
}

/* California's registry ------------------------------------------------------- */

export const REGISTRY_URL = "https://cppa.ca.gov/data_broker_registry/registry.csv";
const REFRESH_DAYS = 30;
/** After a failed download. */
const RETRY_DAYS = 1;
const REQUEST_TIMEOUT_MS = 60_000;
const MAX_REGISTRY_BYTES = 16 * 1024 * 1024;
/** Fewer companies than this means the file isn't what it was. It holds more than 600. */
const LEAST_COMPANIES = 100;
const REGISTRY_KEY = "companies.registry";
const DIGEST_KEY = "companies.digest";

type RegistryRow = Pick<Company, "name" | "email" | "page"> & { id: string; website?: string };
interface RegistryState {
  at: string;
  ok: boolean;
  /** Why the last download didn't work. The list from before stays. */
  problem: string | null;
  etag?: string;
  rows: RegistryRow[];
}

/** Rows of a CSV file, quotes and line breaks inside quotes included. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const src = text.replace(/^\ufeff/, "");
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (quoted) {
      if (c !== '"') cell += c;
      else if (src[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === "," || c === "\n") {
      row.push(cell.replace(/\r$/, ""));
      cell = "";
      if (c === "\n") {
        rows.push(row);
        row = [];
      }
    } else cell += c;
  }
  if (cell || row.length) rows.push([...row, cell]);
  return rows;
}

const EMAIL = /^[^\s@<>"',;]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/i;

/** The rows of California's file. Columns are found by their headings, and a changed file is refused whole. */
export function readRegistry(text: string): RegistryRow[] {
  const [head = [], ...rows] = parseCsv(text);
  const titles = head.map((h) => h.toLowerCase().replace(/\s+/g, " ").trim());
  const column = (test: (h: string) => boolean) => {
    const i = titles.findIndex(test);
    if (i < 0) throw new PdError("registry_changed", "California's registry changed its columns.");
    return i;
  };
  const at = {
    id: column((h) => h.startsWith("broker id")),
    name: column((h) => h.startsWith("data broker name")),
    email: column((h) => h.includes("primary contact email")),
    website: column((h) => h.startsWith("data broker primary website") && !h.includes("exercise")),
    page: column((h) => h.includes("how consumers can exercise")),
  };
  const web = (raw: string) => {
    const first = raw.trim().split(/\s+/)[0] ?? "";
    const url = /^https?:\/\//i.test(first) ? first : `https://${first}`;
    return first.includes(".") && URL.canParse(url) ? url : undefined;
  };
  const out = rows.flatMap((r): RegistryRow[] => {
    const cell = (i: number) =>
      (r[i] ?? "")
        .replace(/\p{C}+/gu, " ")
        .replace(/\s+/g, " ")
        .trim();
    const id = cell(at.id);
    const name = cell(at.name).slice(0, 200);
    if (!/^\d+$/.test(id) || !name) return [];
    const email = cell(at.email).toLowerCase();
    return [
      {
        id: `ca-${id}`,
        name,
        ...(EMAIL.test(email) ? { email } : {}),
        page: web(cell(at.page)),
        website: web(cell(at.website)),
      },
    ];
  });
  if (out.length < LEAST_COMPANIES) {
    throw new PdError("registry_changed", "California's registry came back nearly empty.");
  }
  return out;
}

/** A company name without its legal form, so "Acme Data, Inc." and "ACME DATA LLC" are one. */
export const nameKey = (name: string) =>
  name
    .toLowerCase()
    .replace(/\bd\/?b\/?a\b.*$/, "")
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\b(inc|incorporated|llc|corp|corporation|co|company|ltd|limited|lp|llp|the)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/**
 * The shipped list with companies registered since. A company it already has
 * stays as it is, since its address may be a reviewed correction. A new number
 * for a company it knows by name or address is noted, never written to twice.
 */
export function withRegistry(list: Company[], rows: RegistryRow[]): Company[] {
  const out = list.map((c) => ({ ...c, ids: [...c.ids] }));
  const byId = new Set(out.flatMap((c) => c.ids));
  const byName = new Map(out.map((c) => [nameKey(c.name), c]));
  const byEmail = new Map(out.flatMap((c) => (c.email ? [[c.email, c] as const] : [])));
  for (const r of rows) {
    if (byId.has(r.id)) continue;
    const known = byName.get(nameKey(r.name)) ?? (r.email ? byEmail.get(r.email) : undefined);
    if (known) {
      known.ids.push(r.id);
      continue;
    }
    const page = r.page ?? r.website;
    if (!r.email && !page) continue;
    const added: Company = {
      ids: [r.id],
      name: r.name,
      kind: "other",
      domains: domainsOf([r.email, r.website, r.page]),
      ...(r.email ? { email: r.email } : {}),
      ...(page ? { page } : {}),
    };
    out.push(added);
    byName.set(nameKey(r.name), added);
    if (r.email) byEmail.set(r.email, added);
  }
  return out;
}

const registryState = (ctx: Context) => getSetting<RegistryState>(ctx.db, REGISTRY_KEY);

/** Downloads California's registry when a month has passed. It holds nothing about the household. */
export async function refreshRegistry(ctx: Context, now = new Date(), fetcher: typeof fetch = fetch) {
  if (!autopilotOn(ctx)) return null;
  const last = registryState(ctx);
  const wait = (last && !last.ok ? RETRY_DAYS : REFRESH_DAYS) * DAY;
  if (last && Date.parse(last.at) + wait > now.getTime()) return null;
  const at = now.toISOString();
  let next: RegistryState;
  try {
    const res = await fetcher(REGISTRY_URL, {
      headers: { Accept: "text/csv", ...(last?.etag && last.rows.length ? { "If-None-Match": last.etag } : {}) },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (res.status === 304 && last) next = { ...last, at, ok: true, problem: null };
    else {
      if (!res.ok)
        throw new PdError("registry_unreachable", `California's registry answered with error ${res.status}.`);
      const text = await res.text();
      if (text.length > MAX_REGISTRY_BYTES)
        throw new PdError("registry_changed", "California's registry is too large.");
      next = { at, ok: true, problem: null, etag: res.headers.get("etag") ?? undefined, rows: readRegistry(text) };
    }
  } catch (e) {
    const why = e instanceof PdError ? e.message : "California's registry couldn't be reached.";
    next = { ...(last ?? { rows: [] }), at, ok: false, problem: `${why} The list from before is still used.` };
  }
  setSetting(ctx.db, REGISTRY_KEY, next);
  audit(ctx.db, ctx.actor, "companies.refresh", "company_list", null, { ok: next.ok, rows: next.rows.length });
  return { ok: next.ok, problem: next.problem, rows: next.rows.length };
}

/* The rows ------------------------------------------------------------------- */

const rowFor = (c: Company) => {
  const entry = {
    slug: companySlug(c),
    name: c.name,
    domain: c.domains[0] ?? new URL(c.page!).hostname,
    category: CATEGORY[c.kind],
    covers: [],
    opt_out: {
      method: c.email ? "email" : "form",
      ...(c.email ? { email: c.email } : {}),
      ...(c.page ? { url: c.page } : {}),
      // Enough to find a record; a letter gives every name and address on file (letters.ts).
      needs: ["name", "city", "optout_email"],
      needs_email_confirm: false,
      confirm_form: false,
      needs_id: false,
      one_per_email: false,
      captcha: false,
      legal_basis: "voluntary",
      honors: "everyone",
      steps: [],
    },
    recheck_days: ASK_AGAIN_DAYS,
    notes: COMPANY_FORM_NOTES,
    company: c,
  };
  return {
    slug: entry.slug,
    name: c.name,
    domain: entry.domain,
    category: entry.category,
    tier: 3,
    optOutMethod: entry.opt_out.method as "email" | "form",
    recheckDays: ASK_AGAIN_DAYS,
    catalogVersion: COMPANY_VERSION,
    inCatalog: false,
    entry: entry as unknown as Record<string, unknown>,
  };
};

const COMPANY_FORM_NOTES =
  "This is the company's own privacy page. Find its request form from here (on this company's site, or the privacy request service it links to), ask it to delete the data and stop selling or sharing it, and fill in only what the form can't do without. If it needs anything the job doesn't give, an account or a phone code, report needs_human with step manual.";

/**
 * Puts the list in the broker table when it, or the catalog, changed. Only
 * while Broker Break is switched on, so an update alone adds nothing.
 */
export function syncCompanies(ctx: Context, list = bundled as Company[]) {
  if (!autopilotOn(ctx)) return null;
  const rows = registryState(ctx)?.rows ?? [];
  const digest = createHash("sha256")
    .update(JSON.stringify([list, rows, getSetting(ctx.db, "catalog.digest") ?? null]))
    .digest("hex")
    .slice(0, 16);
  if (getSetting<string>(ctx.db, DIGEST_KEY) === digest) return null;

  const covered = new Set<string>();
  for (const b of ctx.db.select().from(broker).where(eq(broker.inCatalog, true)).all()) {
    covered.add(b.domain);
    for (const d of entryOf(b).covers ?? []) covered.add(d);
  }
  const inCatalog = (c: Company) => c.domains.some((d) => covered.has(d) || [...covered].some((x) => onDomain(x, d)));
  const wanted = withRegistry(list, rows)
    // The catalog's sites are searched for people in the US only.
    .filter((c) => onlyAbroad(c) || !inCatalog(c))
    .map(rowFor);
  const result = { companies: wanted.length, added: 0, updated: 0, retired: 0 };
  ctx.db.transaction((tx) => {
    const before = new Map(
      tx
        .select({ slug: broker.slug, entry: broker.entry })
        .from(broker)
        .where(eq(broker.catalogVersion, COMPANY_VERSION))
        .all()
        .map((b) => [b.slug, JSON.stringify(b.entry)]),
    );
    for (const row of wanted) {
      const old = before.get(row.slug);
      if (old === JSON.stringify(row.entry)) continue;
      if (old === undefined) result.added++;
      else result.updated++;
      tx.insert(broker).values(row).onConflictDoUpdate({ target: broker.slug, set: row }).run();
    }
    result.retired = retire(tx, new Set(wanted.map((w) => w.slug)));
  });
  setSetting(ctx.db, DIGEST_KEY, digest);
  audit(ctx.db, ctx.actor, "companies.sync", "company_list", null, result);
  return result;
}

/** Companies no longer on the list: gone, or kept without letters when something points at them. */
function retire(tx: Tx, keep: Set<string>): number {
  const gone = tx
    .select()
    .from(broker)
    .where(and(eq(broker.catalogVersion, COMPANY_VERSION), notInArray(broker.slug, [...keep])))
    .all()
    .filter((b) => !isRetired(b));
  for (const b of gone) {
    const used = [privacyCase, removalRequest, mailMessage].some((t) =>
      tx.select({ slug: t.brokerSlug }).from(t).where(eq(t.brokerSlug, b.slug)).limit(1).get(),
    );
    if (!used) tx.delete(broker).where(eq(broker.slug, b.slug)).run();
    else
      tx.update(broker)
        .set({ entry: { ...b.entry, retired: true } })
        .where(eq(broker.slug, b.slug))
        .run();
  }
  return gone.length;
}

/* Who gets written to --------------------------------------------------------- */

/** The household's one choice of which companies hear from it. */
export interface CompanyChoice {
  skipKinds: CompanyKind[];
  /** Only companies on a state's official registry. */
  registeredOnly: boolean;
  /** Companies left out by name, as slugs. */
  skip: string[];
}
const CHOICE_KEY = "letters.companies";
/** Sellers of work contact details know people by a work address, which a personal letter doesn't give. */
const DEFAULT_CHOICE: CompanyChoice = { skipKinds: ["work-contacts"], registeredOnly: false, skip: [] };

export const companyChoice = (ctx: Context): CompanyChoice => ({
  ...DEFAULT_CHOICE,
  ...getSetting<Partial<CompanyChoice>>(ctx.db, CHOICE_KEY),
});

export function setCompanyChoice(ctx: Context, input: Partial<CompanyChoice>): CompanyChoice {
  requirePerson(ctx.actor, "choose which companies get letters");
  const next = { ...companyChoice(ctx), ...input };
  const bad = next.skipKinds.find((k) => !COMPANY_KINDS.includes(k));
  if (bad) throw new PdError("invalid_setting", `"${bad}" isn't a kind of company.`, { field: "skipKinds" });
  next.skip = [...new Set(next.skip)].filter((s) => /^co-[a-z0-9-]+$/.test(s));
  setSetting(ctx.db, CHOICE_KEY, next);
  audit(ctx.db, ctx.actor, "companies.choose", "settings", CHOICE_KEY, {
    skipKinds: next.skipKinds,
    registeredOnly: next.registeredOnly,
    skipped: next.skip.length,
  });
  return next;
}

/** Asks one company, or leaves it out. */
export function askCompany(ctx: Context, slug: string, ask: boolean): CompanyChoice {
  const { skip } = companyChoice(ctx);
  return setCompanyChoice(ctx, { skip: ask ? skip.filter((s) => s !== slug) : [...skip, slug] });
}

/** Companies the household writes to, people search and public records first: those show details to anyone. */
export function chosenCompanies(ctx: Context, jurisdiction?: string): BrokerRow[] {
  const choice = companyChoice(ctx);
  const skip = new Set(choice.skip);
  const rank = (b: BrokerRow) => COMPANY_KINDS.indexOf(companyOf(b).kind);
  return ctx.db
    .select()
    .from(broker)
    .where(eq(broker.catalogVersion, COMPANY_VERSION))
    .all()
    .filter((b) => {
      const c = companyOf(b);
      return (
        !isRetired(b) &&
        !skip.has(b.slug) &&
        !choice.skipKinds.includes(c.kind) &&
        (!choice.registeredOnly || isRegistered(c) || onlyAbroad(c)) &&
        (!jurisdiction || holdsPeopleOf(c, jurisdiction))
      );
    })
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

/** Every company on the list, for the page where someone looks one up or leaves one out. */
export function listCompanies(ctx: Context) {
  const { skip, skipKinds, registeredOnly } = companyChoice(ctx);
  const rows = ctx.db.select().from(broker).where(eq(broker.catalogVersion, COMPANY_VERSION)).all();
  // Before it's first switched on the list isn't in the database yet.
  const known = rows.length
    ? rows.filter((b) => !isRetired(b)).map((b) => ({ slug: b.slug, c: companyOf(b) }))
    : (bundled as Company[]).map((c) => ({ slug: companySlug(c), c }));
  // Companies in other countries are only listed for a household with someone there.
  const homes = ctx.db.selectDistinct({ home: person.jurisdiction }).from(person).all();
  return known
    .filter(({ c }) => !onlyAbroad(c) || homes.some(({ home }) => holdsPeopleOf(c, home)))
    .map(({ slug, c }) => ({
      slug,
      name: c.name,
      kind: c.kind,
      domain: c.domains[0] ?? null,
      page: c.page ?? null,
      /** How it's asked: by letter, by an agent on its form, or not at all when it gives neither. */
      by: c.email ? ("letter" as const) : c.page ? ("form" as const) : null,
      registered: isRegistered(c),
      states: c.states?.length ? c.states : null,
      skipped:
        skip.includes(slug) || skipKinds.includes(c.kind) || (registeredOnly && !isRegistered(c) && !onlyAbroad(c)),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The list's own state for screens: how many companies of each kind, and how the monthly refresh went. */
export function companyListState(ctx: Context) {
  const r = registryState(ctx);
  const all = listCompanies(ctx);
  return {
    total: all.length,
    asked: all.filter((c) => !c.skipped && c.by).length,
    kinds: COMPANY_KINDS.map((kind) => ({
      kind,
      label: COMPANY_KIND_LABELS[kind],
      count: all.filter((c) => c.kind === kind).length,
    })),
    checkedAt: r?.at ?? null,
    problem: r?.problem ?? null,
    choice: companyChoice(ctx),
  };
}
