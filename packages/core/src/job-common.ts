import { rmSync } from "node:fs";
import { resolve, sep } from "node:path";
import { and, eq, inArray } from "drizzle-orm";
import type { BrokerEntry } from "./catalog/schema";
import type { Context } from "./context";
import type { Tx } from "./db";
import { type broker, type IdentifierKind, identifier, type ListingStatus, listing, person, task } from "./db/schema";
import { PdError } from "./errors";
import { removeEvidence, storeEvidence } from "./evidence";
import { newId } from "./ids";
import { assertTransition } from "./listing-status";

/** Shared by scan and opt-out jobs. */

export const LEASE_MINUTES = 120;
/** A blocked or failed job is retried after this long. */
export const RETRY_AFTER_HOURS = 24;
export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

export const leaseCutoff = (now: Date) => new Date(now.getTime() - LEASE_MINUTES * 60_000).toISOString();
export const leaseExpiry = (now: Date) => new Date(now.getTime() + LEASE_MINUTES * 60_000).toISOString();

export type BrokerRow = typeof broker.$inferSelect;
export const entryOf = (b: BrokerRow) => b.entry as unknown as BrokerEntry;

/**
 * A parent company's brands in the catalog, best first: entries that name it
 * as `parent`, and entries whose domain it lists under `covers`.
 */
export function childrenOf(brokers: BrokerRow[], parent: BrokerRow): BrokerRow[] {
  const covers = new Set(entryOf(parent).covers ?? []);
  return brokers
    .filter((b) => b.slug !== parent.slug && (b.parentSlug === parent.slug || covers.has(b.domain)))
    .sort((a, b) => a.tier - b.tier || a.slug.localeCompare(b.slug));
}

/** Brokers whose one opt-out covers other brands, so they go first. */
export function parentSlugs(brokers: BrokerRow[]): Set<string> {
  return new Set(
    brokers.filter((b) => (entryOf(b).covers ?? []).length > 0 || childrenOf(brokers, b).length > 0).map((b) => b.slug),
  );
}

export interface Ident {
  kind: IdentifierKind;
  value: string;
  current: boolean;
}

export function identifiersFor(ctx: Context, personId: string): Ident[] {
  return ctx.db
    .select()
    .from(identifier)
    .where(eq(identifier.personId, personId))
    .all()
    .map((r) => ({
      kind: r.kind,
      value: ctx.vault.open(r.valueSealed, `identifier.value.${r.kind}`),
      current: r.isCurrent,
    }));
}

/** What an agent may type into a search: every name and alias, and current cities. */
export function searchTerms(ids: Ident[]) {
  return {
    names: [...new Set(ids.filter((i) => i.kind === "name" || i.kind === "alias").map((i) => i.value))],
    cities: ids.filter((i) => i.kind === "city" && i.current).map((i) => i.value),
  };
}

/** What an agent uses only to judge whether a result is this person. Never typed into a site. */
export function matchHints(ids: Ident[], now: Date): { age?: number; pastCities: string[]; relatives: string[] } {
  const dob = ids.find((i) => i.kind === "dob")?.value;
  return {
    ...(dob ? { age: ageFrom(dob, now) } : {}),
    pastCities: ids.filter((i) => i.kind === "city" && !i.current).map((i) => i.value),
    relatives: ids.filter((i) => i.kind === "relative").map((i) => i.value),
  };
}

/** Active people with at least one name or alias: the only people a job can be built for. */
export function searchablePeople(ctx: Context, personId?: string) {
  const active = ctx.db
    .select()
    .from(person)
    .where(personId ? and(eq(person.active, true), eq(person.id, personId)) : eq(person.active, true))
    .all();
  const named = new Set(
    ctx.db
      .selectDistinct({ p: identifier.personId })
      .from(identifier)
      .where(inArray(identifier.kind, ["name", "alias"]))
      .all()
      .map((r) => r.p),
  );
  return { ready: active.filter((p) => named.has(p.id)), unnamed: active.filter((p) => !named.has(p.id)) };
}

export function ageFrom(dob: string, now: Date): number {
  const d = new Date(`${dob}T00:00:00Z`);
  let age = now.getUTCFullYear() - d.getUTCFullYear();
  const beforeBirthday =
    now.getUTCMonth() < d.getUTCMonth() || (now.getUTCMonth() === d.getUTCMonth() && now.getUTCDate() < d.getUTCDate());
  if (beforeBirthday) age--;
  return age;
}

export const slug = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\w\s-]/g, "")
    .trim()
    .replace(/[\s_]+/g, "-");

export function splitName(full: string) {
  const parts = full.trim().split(/\s+/);
  return {
    first: parts[0] ?? "",
    middle: parts.length > 2 ? parts.slice(1, -1).join(" ") : "",
    last: parts.length > 1 ? parts[parts.length - 1]! : "",
  };
}

export function splitCity(value: string) {
  const m = value.match(/^(.*?),\s*([A-Za-z]{2})$/);
  return m ? { city: m[1]!.trim(), state: m[2]!.toUpperCase() } : { city: value.trim(), state: "" };
}

/** Fills a search URL template. Returns null if it needs a value we don't have. */
export function fillTemplate(template: string, values: Record<string, string>): string | null {
  let missing = false;
  const url = template.replace(/\{(\w+)\}/g, (_, key: string) => {
    const v = values[key];
    if (!v) missing = true;
    return encodeURIComponent(v ?? "");
  });
  return missing ? null : url;
}

export function normalizeListingUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    // Don't echo the value: listing URLs contain names.
    throw new PdError("invalid_listing_url", "A listing URL isn't a valid URL.");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:")
    throw new PdError("invalid_listing_url", "Listing URLs use http(s).");
  u.hash = "";
  u.hostname = u.hostname.toLowerCase().replace(/^www\./, "");
  const path = u.pathname.replace(/\/+$/, "") || "/";
  return `${u.protocol}//${u.hostname}${u.port ? `:${u.port}` : ""}${path}${u.search}`;
}

const LABEL = "(?!-)[a-z0-9-]{1,63}(?<!-)";
/** A public host name: labels and a top-level domain of letters. No IP addresses or single-label names. */
export const DOMAIN = new RegExp(`^${LABEL}(\\.${LABEL})*\\.[a-z]{2,63}$`);
/** Country-code second levels, as in co.uk or com.au: the site's own name is one label further left. */
const SECOND_LEVELS = new Set(["co", "com", "org", "net", "gov", "edu", "ac", "ne", "or", "go"]);

/**
 * The site a host belongs to, without subdomains: example.com for
 * people.example.com, and blogspot.com for jane-doe.blogspot.com. Subdomains
 * can carry a name, and this value is stored unsealed. Null for hosts that
 * aren't public names (IP addresses, localhost).
 */
export function siteOf(host: string): string | null {
  const h = host.toLowerCase().replace(/^www\./, "");
  if (!DOMAIN.test(h)) return null;
  const labels = h.split(".");
  const keep = labels.length >= 3 && labels.at(-1)!.length === 2 && SECOND_LEVELS.has(labels.at(-2)!) ? 3 : 2;
  return labels.slice(-keep).join(".");
}

export const onDomain = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`);

/** An email really came from a domain: a DKIM signature from it passed, as the receiving server recorded. */
export const signedBy = (m: { dkimPass: string[] }, domain: string) => m.dkimPass.some((d) => onDomain(d, domain));

/** Options a job runner passes in: where agents read handed-out files and write evidence. */
export interface RunnerOptions {
  /**
   * A folder the runner owns. Files the job hands out go here, and evidence
   * files have to be inside it, and are deleted once they're sealed. Defaults to <data>/jobs.
   */
  filesDir?: string;
}

/**
 * Seals evidence files before a report's transaction, then runs it. If the
 * transaction fails, the sealed copies are removed again. Sources inside the
 * runner's folder are deleted once sealed and committed; with that folder set,
 * no source outside it is taken.
 */
export function withEvidence<T>(
  ctx: Context,
  files: { ownerId: string; source: string }[],
  run: (stored: Map<string, string>) => T,
  opts: RunnerOptions = {},
): T {
  const stored = new Map<string, string>();
  try {
    for (const f of files) stored.set(f.ownerId, storeEvidence(ctx, f.source, f.ownerId, opts.filesDir));
    const out = run(stored);
    if (opts.filesDir) for (const f of files) removeIfInside(f.source, opts.filesDir);
    return out;
  } catch (e) {
    for (const path of stored.values()) removeEvidence(ctx, path);
    throw e;
  }
}

/** Deletes a file only when it is inside `dir`, the runner's own folder. */
export function removeIfInside(file: string, dir: string) {
  const full = resolve(file);
  if (full.startsWith(resolve(dir) + sep)) rmSync(full, { force: true });
}

export function addTask(tx: Tx, stamp: string, values: Omit<typeof task.$inferInsert, "id" | "createdAt">): string {
  const id = newId("tsk");
  tx.insert(task)
    .values({ ...values, id, createdAt: stamp })
    .run();
  return id;
}

/** Moves a listing along, checking the transition. Does nothing without a listing or when it's already there. */
export function setListingStatus(tx: Tx, listingId: string | null, to: ListingStatus, stamp: string) {
  if (!listingId) return;
  const l = tx.select({ status: listing.status }).from(listing).where(eq(listing.id, listingId)).get();
  if (!l || l.status === to) return;
  assertTransition(l.status, to);
  tx.update(listing).set({ status: to, statusChangedAt: stamp }).where(eq(listing.id, listingId)).run();
}
