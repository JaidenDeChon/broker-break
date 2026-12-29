#!/usr/bin/env bun
/**
 * Rebuilds packages/core/data/companies.json, the list of companies letters go
 * to, from a checkout of f-ck_data_brokers (MIT, see THIRD_PARTY_NOTICES.md):
 * the merged California, Oregon and Texas data broker registries, companies on
 * no registry that sell personal data, and its reviewed corrections.
 *
 *   bun scripts/companies/import.ts <checkout>
 *
 * The app refreshes the California part itself once a month (companies.ts);
 * Oregon asks programs not to fetch its registry and Texas only offers a
 * download, so those two move when this is run again.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { COMPANY_KINDS, type Company, type CompanyKind, domainsOf } from "../../packages/core/src/companies";

interface SourceEntry {
  name: string;
  email?: string;
  website?: string;
  rights_url?: string;
  same_as?: string;
  only?: string[];
  business?: boolean;
  request_subject?: string;
}
interface Fix extends Partial<SourceEntry> {
  preferred?: boolean;
  preferred_page?: boolean;
  also?: string[];
}
interface Reported {
  name: string;
  evidence: string;
  only?: string[];
}

const checkout = process.argv[2];
if (!checkout) {
  console.error("Usage: bun scripts/companies/import.ts <f-ck_data_brokers checkout>");
  process.exit(1);
}
const data = join(checkout, "src", "fuck_data_brokers", "data");
const read = <T>(file: string) => JSON.parse(readFileSync(join(data, file), "utf8")) as T;

const listed = read<{ brokers: Record<string, SourceEntry> }>("brokers.json").brokers;
const fixes = read<{
  brokers: Reported[];
  dead: Record<string, string>;
  found: Record<string, Fix>;
  left_out: Record<string, Fix>;
}>("more_brokers.json");
const types = read<{ types: Record<string, string> }>("broker_types.json").types;
const markets = read<{
  withheld: Record<string, string>;
  providers: Record<string, { enforce_market?: boolean; sources: { markets: string[] }[] }>;
}>("batch_markets.json");

/** Accounts a person holds; they get their own letters (once-steps.ts). */
const isAccount = (key: string) => key.startsWith("app-") || key.startsWith("tel-");
const leftOut = new Set(Object.entries(fixes.left_out).flatMap(([key, f]) => [key, ...(f.also ?? [])]));
const dead = new Set(Object.keys(fixes.dead).map((a) => a.toLowerCase()));
const evidence = new Map(fixes.brokers.map((b) => [b.name, b.evidence]));
/** The place name the list uses for a US state without its own privacy law; an entry that names it covers every state. */
const EVERY_STATE = "us_other";

/** Mailboxes that belong to another department, though the registry lists them for opt-outs. */
const OTHER_DEPARTMENT = /account|billing|sales|tax/i;

function addressOf(key: string, ids: string[]): string {
  if (!listed[key]!.email) return "";
  const open = ids
    .map((id) => ({ registry: id.split("-")[0], email: listed[id]!.email?.toLowerCase() ?? "" }))
    .filter((a) => a.email && !dead.has(a.email));
  // Oregon alone asks for the address opt-outs go to; the others list a general contact.
  const oregon = open.find((a) => a.registry === "or" && !OTHER_DEPARTMENT.test(a.email.split("@")[0]!));
  return (oregon ?? open[0])?.email ?? "";
}

const web = (raw: string | undefined) => {
  const text = (raw ?? "").trim().split(/[\s;,]+/)[0] ?? "";
  const url = /^https?:\/\//i.test(text) ? text : text.includes(".") ? `https://${text}` : "";
  return URL.canParse(url) ? url : "";
};

function statesOf(key: string): string[] | undefined {
  const p = markets.providers[key];
  if (!p?.enforce_market) return undefined;
  const all = p.sources.flatMap((s) => s.markets);
  if (all.includes("US")) return undefined;
  return [...new Set(all.filter((m) => m.startsWith("US-")).map((m) => m.slice(3)))].sort();
}

const out: Company[] = [];
for (const [key, b] of Object.entries(listed)) {
  if (isAccount(key) || b.same_as || leftOut.has(key) || key in markets.withheld) continue;
  // Letters go out for people in the US only.
  if (b.only && !b.only.includes(EVERY_STATE) && !b.only.includes("california")) continue;
  const states = b.only && !b.only.includes(EVERY_STATE) ? ["CA"] : statesOf(key);
  if (states?.length === 0) continue;
  const ids = [key, ...Object.keys(listed).filter((k) => listed[k]!.same_as === key && !leftOut.has(k))];
  let email = addressOf(key, ids);
  let page = web(b.rights_url);
  let subject = b.request_subject;
  const fix = fixes.found[key];
  if (fix?.preferred_page) page = web(fix.rights_url) || page;
  else if (fix && (!email || fix.preferred)) {
    if (fix.email || fix.preferred) email = (fix.email ?? "").toLowerCase();
    page = web(fix.rights_url) || page;
    subject = fix.request_subject ?? subject;
  }
  const type = b.business ? "work-contacts" : types[key];
  const kind = (COMPANY_KINDS as readonly string[]).includes(type ?? "") ? (type as CompanyKind) : "other";
  const website = web(b.website);
  if (!email && !page && !website) continue;
  const domains = domainsOf([email, website, page]);
  const name = b.name.replace(/\s+/g, " ").trim();
  out.push({
    ids: ids.sort((x, y) => (x === key ? -1 : y === key ? 1 : x.localeCompare(y))),
    name,
    kind,
    domains,
    ...(email ? { email } : {}),
    ...(page || website ? { page: page || website } : {}),
    ...(subject ? { subject } : {}),
    ...(states ? { states } : {}),
    ...(evidence.has(name) ? { source: evidence.get(name) } : {}),
  });
}
out.sort((a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }) || a.ids[0]!.localeCompare(b.ids[0]!));
const file = join(import.meta.dir, "..", "..", "packages", "core", "data", "companies.json");
// One company a line, so a diff shows which ones changed.
writeFileSync(file, `[\n${out.map((c) => JSON.stringify(c)).join(",\n")}\n]\n`);
console.log(JSON.stringify({ companies: out.length, email: out.filter((c) => c.email).length }));
