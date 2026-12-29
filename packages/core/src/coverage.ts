import { eq } from "drizzle-orm";
import { type BrokerEntry, coversJurisdiction } from "./catalog/schema";
import type { Context } from "./context";
import { broker } from "./db/schema";
import { type BrokerRow, entryOf } from "./job-common";
import {
  ENABLED_JURISDICTIONS,
  JURISDICTIONS,
  type JurisdictionCode,
  requireEnabledJurisdiction,
} from "./jurisdictions";

/**
 * What Broker Break covers in each state, counted from the broker table: the
 * catalog's sites, and the companies behind them (several sites can belong to
 * one). Only what the catalog says; an entry without a list of states is a
 * national site.
 */

const catalogRows = (ctx: Context) => ctx.db.select().from(broker).where(eq(broker.inCatalog, true)).all();

/** The site at the top of a brand's family, or the site itself. */
function ownerOf(b: BrokerRow, bySlug: Map<string, BrokerRow>): BrokerRow {
  const seen = new Set<string>();
  let top = b;
  while (top.parentSlug && !seen.has(top.slug)) {
    seen.add(top.slug);
    const parent = bySlug.get(top.parentSlug);
    if (!parent) break;
    top = parent;
  }
  return top;
}

const byName = (names: Iterable<string>) => [...new Set(names)].sort((a, b) => a.localeCompare(b));

function count(rows: BrokerRow[], state: JurisdictionCode) {
  const bySlug = new Map(rows.map((b) => [b.slug, b]));
  const covering = rows.filter((b) => coversJurisdiction(entryOf(b), state));
  const listsStates = (entry: BrokerEntry) => Boolean(entry.jurisdictions);
  const companies = byName(covering.map((b) => ownerOf(b, bySlug).name));
  const brokers = byName(covering.map((b) => b.name));
  return {
    state,
    name: JURISDICTIONS[state],
    brokers: { count: covering.length, names: brokers },
    companies: { count: companies.length, names: companies },
    /** Of the brokers: sites that cover the whole country, and ones whose entry names this state. */
    national: covering.filter((b) => !listsStates(entryOf(b))).length,
    stateSpecific: covering.filter((b) => listsStates(entryOf(b))).length,
  };
}

/** One state's brokers and companies, with their names. */
export const coverageFor = (ctx: Context, state: string) => count(catalogRows(ctx), requireEnabledJurisdiction(state));

/** Every state's counts, without the names. */
export function coverageByState(ctx: Context) {
  const rows = catalogRows(ctx);
  return [...ENABLED_JURISDICTIONS].sort().map((state) => {
    const c = count(rows, state);
    return { state, name: c.name, brokers: c.brokers.count, companies: c.companies.count };
  });
}
