import { audit, requirePerson } from "./audit";
import { autopilotOn } from "./autopilot";
import type { Context } from "./context";
import { PdError } from "./errors";
import type { NoAddressCode } from "./mail-failures";
import { getMailbox, getOptOutEmail, getPerson } from "./people";
import { deleteSetting, getSetting, setSetting } from "./settings";

/**
 * Which address each company sees on a person's letters. A setup choice, made
 * once. With one address per company, a reply (or later spam) shows which
 * company it was given to. Adapted from f-ck_data_brokers (MIT), see
 * THIRD_PARTY_NOTICES.md.
 *
 * - `same`: the opt-out address, for everyone. The default.
 * - `plus`: jane+co-spokeo@example.com. Most providers deliver it to jane@,
 *   but a company can guess the address behind it.
 * - `catch_all`: spokeo@jane.example, at a domain of the person's own that
 *   delivers every address to the opt-out inbox.
 * - `simplelogin`: an alias made at SimpleLogin, which forwards to the inbox.
 *
 * Every address made is remembered, sealed, also after the choice changes, so
 * late replies still find their company.
 */

export const ADDRESS_MODES = ["same", "plus", "catch_all", "simplelogin"] as const;
export type AddressMode = (typeof ADDRESS_MODES)[number];

interface AddressChoice {
  mode: AddressMode;
  /** catch_all: the person's own domain. */
  domain?: string;
  /** simplelogin: their API key. */
  apiKey?: string;
}

/** An address made for one company. */
export interface CompanyAddress {
  slug: string;
  mode: AddressMode;
  /** What it was made from (the opt-out address, or the domain); a new one makes new addresses. */
  base: string;
  address: string;
  /** simplelogin: the alias's number there, and the inbox it forwards to, which letters have to come from. */
  aliasId?: number;
  inbox?: string;
}

export interface AddressDeps {
  fetch?: typeof fetch;
  autopilotOn?: (ctx: Context) => boolean;
}

const CHOICE_KEY = "mail.address_choice";
const BOOK_KEY = "mail.company_addresses";
const PROBLEM_KEY = "mail.address_problem";
const SEAL = { choice: "settings.mail_address_choice", book: "settings.mail_company_addresses" };

/** RFC 5321's limit on the part before the @. */
const MAX_LOCAL_PART = 64;
const PLUS_TAG = "co-";
/** Shared by everyone who has an account there: "company@gmail.com" is a stranger's inbox. */
const SHARED_DOMAINS = new Set([
  "gmail.com",
  "googlemail.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "msn.com",
  "yahoo.com",
  "icloud.com",
  "me.com",
  "mac.com",
  "aol.com",
  "proton.me",
  "protonmail.com",
  "pm.me",
  "gmx.com",
  "gmx.net",
  "mail.com",
  "zoho.com",
  "yandex.com",
  "fastmail.com",
  "tutanota.com",
  "simplelogin.com",
]);
const DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/;
const ADDRESS = /^[a-z0-9._%+=-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/;

const open = <T>(ctx: Context, key: string, seal: string, personId: string): T | undefined => {
  const sealed = getSetting<string>(ctx.db, key, personId);
  return sealed ? (JSON.parse(ctx.vault.open(sealed, seal)) as T) : undefined;
};
const choiceOf = (ctx: Context, personId: string): AddressChoice =>
  open<AddressChoice>(ctx, CHOICE_KEY, SEAL.choice, personId) ?? { mode: "same" };

/** Every address made for one company, this person's old ones included. */
export const companyAddresses = (ctx: Context, personId: string): CompanyAddress[] =>
  open<CompanyAddress[]>(ctx, BOOK_KEY, SEAL.book, personId) ?? [];

/** The setup choice for screens: no key, only whether there is one. */
export function addressChoice(ctx: Context, personId: string) {
  getPerson(ctx, personId, { reveal: false });
  const { mode, domain, apiKey } = choiceOf(ctx, personId);
  return {
    mode,
    domain: domain ?? null,
    hasKey: Boolean(apiKey),
    made: companyAddresses(ctx, personId).length,
    /** Why the last alias couldn't be made, or null when the last one worked. */
    problem: getSetting<{ code: string; message: string; at: string }>(ctx.db, PROBLEM_KEY, personId) ?? null,
  };
}

/** Saves the choice. The SimpleLogin key is kept when left out, and dropped with another choice. */
export function setAddressChoice(
  ctx: Context,
  personId: string,
  input: { mode: AddressMode; domain?: string; apiKey?: string },
) {
  requirePerson(ctx.actor, "choose how letters are addressed");
  getPerson(ctx, personId, { reveal: false });
  const choice: AddressChoice = { mode: input.mode };
  if (input.mode === "catch_all") choice.domain = checkDomain(input.domain ?? "");
  if (input.mode === "simplelogin") {
    choice.apiKey = input.apiKey?.trim() || choiceOf(ctx, personId).apiKey;
    if (!choice.apiKey || !/^[\x21-\x7e]+$/.test(choice.apiKey)) {
      throw new PdError("invalid_address_choice", "Paste an API key from SimpleLogin's settings.", { field: "apiKey" });
    }
  }
  setSetting(ctx.db, CHOICE_KEY, ctx.vault.seal(JSON.stringify(choice), SEAL.choice), personId);
  deleteSetting(ctx.db, PROBLEM_KEY, personId);
  audit(ctx.db, ctx.actor, "person.address_choice.set", "person", personId, { mode: choice.mode });
  return addressChoice(ctx, personId);
}

function checkDomain(raw: string) {
  const domain = raw.trim().toLowerCase().replace(/^@/, "");
  const bad = (message: string) => new PdError("invalid_address_choice", message, { field: "domain" });
  if (!DOMAIN.test(domain)) throw bad("Enter your own domain, like example.com.");
  if (SHARED_DOMAINS.has(domain)) {
    throw bad("That domain is shared by many people, so mail to it wouldn't reach you. Use a domain you own.");
  }
  return domain;
}

/* Making addresses ------------------------------------------------------------ */

const slugPart = (slug: string) =>
  slug
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "company";

/** `make` with the slug, and with a number after it when two companies' names come out the same. */
function unused(slug: string, room: number, taken: Set<string>, make: (part: string) => string) {
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? "" : `-${n}`;
    const address = make(slugPart(slug).slice(0, Math.max(1, room - suffix.length)) + suffix);
    if (!taken.has(address)) return address;
  }
}

function plusAddress(base: string, slug: string, taken: Set<string>) {
  const at = base.lastIndexOf("@");
  const local = base.slice(0, at);
  // An opt-out address that already has a tag keeps it: jane+optout-co-spokeo@.
  const prefix = `${local}${local.includes("+") ? "-" : "+"}${PLUS_TAG}`;
  return unused(slug, MAX_LOCAL_PART - prefix.length, taken, (part) => `${prefix}${part}${base.slice(at)}`);
}

/** One at a time per person: two letters at once must not make two aliases for a company. */
const making = new Map<string, Promise<unknown>>();

/**
 * The address a company gets, the same one every time. Only SimpleLogin needs
 * asking, once per company, and only while Broker Break is switched on; if it
 * can't make one this throws, and the letter waits, since sending from the
 * plain address would give away what the person chose to keep back.
 */
export function addressFor(
  ctx: Context,
  personId: string,
  brokerSlug: string,
  deps: AddressDeps = {},
): Promise<string> {
  return entryFor(ctx, personId, brokerSlug, deps).then((e) => e.address);
}

function entryFor(ctx: Context, personId: string, slug: string, deps: AddressDeps): Promise<CompanyAddress> {
  const run = (making.get(personId) ?? Promise.resolve()).then(() => makeEntry(ctx, personId, slug, deps));
  const settled = run.catch(() => {});
  making.set(personId, settled);
  void settled.then(() => making.get(personId) === settled && making.delete(personId));
  return run;
}

async function makeEntry(ctx: Context, personId: string, slug: string, deps: AddressDeps): Promise<CompanyAddress> {
  const optOut = getOptOutEmail(ctx, personId)?.toLowerCase();
  if (!optOut) throw new PdError("optout_email_missing", "Add an opt-out email address for this person first.");
  const choice = choiceOf(ctx, personId);
  const { mode } = choice;
  if (mode === "same") return { slug, mode, base: optOut, address: optOut };
  const base = mode === "catch_all" ? choice.domain! : optOut;
  const known = companyAddresses(ctx, personId);
  const existing = known.find((e) => e.slug === slug && e.mode === mode && e.base === base);
  if (existing) return existing;

  let made: Pick<CompanyAddress, "address" | "aliasId" | "inbox">;
  if (mode === "simplelogin") {
    made = await noteProblem(ctx, personId, () => simpleLoginAlias(ctx, personId, slug, choice.apiKey!, deps));
  } else {
    const taken = new Set(known.map((e) => e.address));
    made = {
      address:
        mode === "plus"
          ? plusAddress(base, slug, taken)
          : unused(slug, MAX_LOCAL_PART, taken, (part) => `${part}@${base}`),
    };
  }
  const entry = { slug, mode, base, ...made };
  // Read again: remembering it must not drop one saved while SimpleLogin answered.
  const book = [...companyAddresses(ctx, personId), entry];
  setSetting(ctx.db, BOOK_KEY, ctx.vault.seal(JSON.stringify(book), SEAL.book), personId);
  audit(ctx.db, ctx.actor, "person.company_address.make", "person", personId, { broker: slug, mode });
  return entry;
}

/** Which company an address was made for, or null when it's nobody's own. */
export const companyOfAddress = (ctx: Context, personId: string, address: string): string | null =>
  companyFinder(ctx, personId)([address]);

/** companyOfAddress for many emails: opens the sealed list once, and only when there's one to open. */
export function companyFinder(ctx: Context, personId: string): (addresses: string[]) => string | null {
  const byAddress = new Map(companyAddresses(ctx, personId).map((e) => [e.address, e.slug]));
  return (addresses) => {
    for (const a of addresses) {
      const slug = byAddress.get(a.trim().toLowerCase());
      if (slug) return slug;
    }
    return null;
  };
}

/* Sending --------------------------------------------------------------------- */

export interface LetterRoute {
  from: string;
  /** Where the letter is really sent. With SimpleLogin that's its relay for the company, which hides the inbox. */
  to: string;
  replyTo: string;
  /** What the letter itself should name as the person's address. */
  address: string;
}

/**
 * How a letter to `to` has to go so the company sees only its own address.
 * Mail providers refuse a sender they don't know, so a plus address goes in
 * Reply-To while the letter comes from the opt-out address. SimpleLogin swaps
 * the sender itself when the letter goes through its relay.
 */
export async function letterRoute(
  ctx: Context,
  personId: string,
  brokerSlug: string,
  to: string,
  deps: AddressDeps = {},
): Promise<LetterRoute> {
  const { mode, base, address, aliasId, inbox = base } = await entryFor(ctx, personId, brokerSlug, deps);
  if (mode === "simplelogin") {
    const key = choiceOf(ctx, personId).apiKey ?? "";
    const relay = await noteProblem(ctx, personId, () => simpleLoginRelay(ctx, key, aliasId!, to, deps));
    return { from: inbox, to: relay, replyTo: inbox, address };
  }
  return { from: mode === "plus" ? base : address, to, replyTo: address, address };
}

/* SimpleLogin ------------------------------------------------------------------ */

const SIMPLELOGIN = "https://app.simplelogin.io/api";
const REQUEST_TIMEOUT_MS = 30_000;

const noAddress = (message: string, code: NoAddressCode = "alias_failed") => new PdError(code, message);

/** Keeps why SimpleLogin didn't work for the person's page, until it works again. */
async function noteProblem<T>(ctx: Context, personId: string, run: () => Promise<T>): Promise<T> {
  try {
    const out = await run();
    deleteSetting(ctx.db, PROBLEM_KEY, personId);
    return out;
  } catch (e) {
    if (e instanceof PdError && e.code !== "autopilot_off") {
      const problem = { code: e.code, message: e.message, at: new Date().toISOString() };
      setSetting(ctx.db, PROBLEM_KEY, problem, personId);
    }
    throw e;
  }
}

async function simpleLogin(key: string, path: string, body: unknown, deps: AddressDeps) {
  let res: Response;
  try {
    res = await (deps.fetch ?? fetch)(`${SIMPLELOGIN}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { Authentication: key, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw noAddress("SimpleLogin didn't answer. The letter waits and is tried again.");
  }
  if (res.status === 401) {
    throw noAddress("SimpleLogin didn't accept the API key. Paste a new one from its settings.", "alias_key_refused");
  }
  if (res.status === 429) throw noAddress("SimpleLogin asked to slow down. The letter waits and is tried again.");
  const answer = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok || !answer) {
    throw noAddress("SimpleLogin refused the request. Check your account there, such as how many aliases it allows.");
  }
  return answer;
}

function requireAutopilot(ctx: Context, deps: AddressDeps) {
  if (!(deps.autopilotOn ?? autopilotOn)(ctx)) {
    throw noAddress("Broker Break is switched off, so nothing is asked of SimpleLogin.", "autopilot_off");
  }
}

const sameAddress = (a: unknown, b: string | undefined) =>
  typeof a === "string" && a.toLowerCase() === b?.toLowerCase();

/** A new alias that forwards to the opt-out inbox. Checked before it's made, so a wrong setup leaves no pile of aliases. */
async function simpleLoginAlias(ctx: Context, personId: string, slug: string, key: string, deps: AddressDeps) {
  requireAutopilot(ctx, deps);
  const inboxes = [getOptOutEmail(ctx, personId), getMailbox(ctx, personId)?.user];
  const { mailboxes } = await simpleLogin(key, "/v2/mailboxes", undefined, deps);
  const main = Array.isArray(mailboxes) ? mailboxes.find((m) => m?.default === true) : undefined;
  if (!inboxes.some((i) => sameAddress(main?.email, i))) {
    throw noAddress(
      "SimpleLogin forwards to a different inbox. Make the opt-out inbox your default mailbox there.",
      "alias_wrong_inbox",
    );
  }
  const alias = await simpleLogin(key, "/alias/random/new", { note: `Broker Break: ${slug}` }, deps);
  const address = typeof alias.email === "string" ? alias.email.toLowerCase() : "";
  if (!ADDRESS.test(address) || !Number.isSafeInteger(alias.id) || alias.enabled === false) {
    throw noAddress("SimpleLogin didn't return an alias that works. The letter waits and is tried again.");
  }
  return { address, aliasId: alias.id as number, inbox: String(main.email).toLowerCase() };
}

/** SimpleLogin's own address for one company behind an alias. Mail to it reaches the company from the alias. */
async function simpleLoginRelay(ctx: Context, key: string, aliasId: number, to: string, deps: AddressDeps) {
  requireAutopilot(ctx, deps);
  const contact = await simpleLogin(key, `/aliases/${aliasId}/contacts`, { contact: to }, deps);
  const relay = typeof contact.reverse_alias_address === "string" ? contact.reverse_alias_address.toLowerCase() : "";
  if (!ADDRESS.test(relay) || sameAddress(to, relay) || contact.block_forward === true) {
    throw noAddress("SimpleLogin didn't return a relay address for this company. The letter waits and is tried again.");
  }
  return relay;
}
