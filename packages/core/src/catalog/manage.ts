import { and, eq, inArray, isNull, or } from "drizzle-orm";
import { parse as parseYaml, stringify } from "yaml";
import { audit, requirePerson } from "../audit";
import type { Context } from "../context";
import type { Tx } from "../db";
import { broker, listing, mailMessage, OPT_OUT_METHODS, removalRequest, scan, task } from "../db/schema";
import { PdError } from "../errors";
import { type BrokerRow, entryOf, onDomain, siteOf } from "../job-common";
import { loadCatalog } from "./load";
import {
  BROKER_CATEGORIES,
  type BrokerEntry,
  brokerSchema,
  OPT_OUT_NEEDS,
  SEARCH_BY,
  SEARCH_PLACEHOLDERS,
} from "./schema";
import {
  defaultBrokersDir,
  ensureOutsideSite,
  entryColumns,
  entryVersion,
  LOCAL_DRAFT_VERSION,
  OFF_CATALOG_VERSION,
  offCatalogSlug,
  placeholderRow,
  reopenAsMatchReview,
  settleSiteQuestions,
} from "./sync";

/**
 * The catalog as a person manages it in the dashboard (and with pd brokers).
 * Shipped entries come from brokers/*.yaml in the release. A person can edit
 * one (their copy stands until they reset it), add a site of their own, or ask
 * an agent to draft one. Everything they write lives in the database, so an
 * update or a catalog sync never loses it. Only people change the catalog:
 * an entry decides what is sent, and where.
 */

/**
 * Where an entry comes from:
 * - shipped: brokers/*.yaml as released.
 * - edited: a shipped entry a person changed.
 * - local: this install's own, written by a person or an approved agent draft.
 * - outside: a site found by a web search or the new-broker watch that the catalog doesn't cover yet.
 */
export type EntrySource = "shipped" | "edited" | "local" | "outside";

function sourceOf(b: BrokerRow): EntrySource {
  if (b.catalogVersion === OFF_CATALOG_VERSION) return "outside";
  if (b.catalogVersion === LOCAL_DRAFT_VERSION) return "local";
  return b.editedFrom ? "edited" : "shipped";
}

const summary = (b: BrokerRow) => {
  const e = entryOf(b);
  return {
    slug: b.slug,
    name: b.name,
    domain: b.domain,
    category: b.category,
    tier: b.tier,
    method: b.optOutMethod,
    searchable: Boolean(e.search),
    source: sourceOf(b),
    /** An edited entry whose shipped file has changed since: worth a look. */
    shippedChanged: Boolean(b.editedFrom && b.editedFrom !== b.catalogVersion),
    draftStatus: b.draftStatus,
    updatedAt: b.updatedAt,
  };
};

/** Every site agents work on, and the sites outside the catalog that could be added. Not entries that left the catalog. */
export function catalogList(ctx: Context) {
  return ctx.db
    .select()
    .from(broker)
    .where(or(eq(broker.inCatalog, true), eq(broker.catalogVersion, OFF_CATALOG_VERSION)))
    .orderBy(broker.tier, broker.name)
    .all()
    .map(summary);
}

/** The values an entry's lists take, for a form to offer. */
export const CATALOG_CHOICES = {
  categories: BROKER_CATEGORIES,
  methods: OPT_OUT_METHODS,
  needs: OPT_OUT_NEEDS,
  searchBy: SEARCH_BY,
  placeholders: SEARCH_PLACEHOLDERS,
} as const;

function rowOf(ctx: Context | { db: Tx }, slug: string): BrokerRow {
  const b = ctx.db.select().from(broker).where(eq(broker.slug, slug)).get();
  if (!b || (!b.inCatalog && b.catalogVersion !== OFF_CATALOG_VERSION)) {
    throw new PdError("broker_not_found", `No site ${slug} in the catalog.`);
  }
  return b;
}

/** What a person starts from for a new site, or one outside the catalog: its name and domain, and the usual shape. */
export function catalogStarter(b: { name: string; domain: string }): Record<string, unknown> {
  return {
    name: b.name,
    domain: b.domain,
    category: "people_search",
    tier: 3,
    search: { url: `https://${b.domain}/`, by: ["name"], match_hints: ["age", "city", "relatives"] },
    opt_out: { method: "form", url: `https://${b.domain}/`, needs: ["listing_url", "optout_email"] },
    recheck_days: 30,
    sources: [{ title: `${b.name}'s own pages`, url: `https://${b.domain}/` }],
  };
}

/** One site's entry, as an object and as YAML. A site outside the catalog shows its pending draft, or a starter. */
export function catalogEntry(ctx: Context, slug: string) {
  const b = rowOf(ctx, slug);
  const hasEntry = b.entry && "opt_out" in b.entry;
  const entry = hasEntry ? b.entry : { slug: b.slug, ...catalogStarter(b) };
  return { ...summary(b), entry, yaml: stringify(entry) };
}

/**
 * Where adding a site starts: refused if the catalog already covers the domain
 * (with the entry that does), else a starter entry to fill in.
 */
export function catalogNewSite(ctx: Context, rawDomain: string) {
  const domain = siteDomain(rawDomain);
  // A site a search or the watch already found keeps its row, and its history.
  const outside = outsideRow(ctx, domain);
  if (outside) return catalogEntry(ctx, outside.slug);
  const entry = catalogStarter({ name: domain.split(".")[0]!, domain });
  return { slug: null, domain, source: "new" as const, entry, yaml: stringify(entry) };
}

export interface EntryInput {
  /** The entry as an object (the dashboard's form). */
  entry?: unknown;
  /** Or as YAML, the same as a brokers/*.yaml file. */
  yaml?: string;
}

function readInput(input: EntryInput): Record<string, unknown> {
  let raw = input.entry;
  if (typeof input.yaml === "string") {
    try {
      raw = parseYaml(input.yaml);
    } catch (e) {
      throw new PdError("invalid_entry", `That isn't valid YAML: ${(e as Error).message.split("\n")[0]}`, {
        problems: [{ path: "", message: "YAML error" }],
      });
    }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new PdError("invalid_entry", "Give the entry's fields.", { problems: [{ path: "", message: "empty" }] });
  }
  return raw as Record<string, unknown>;
}

/** Checks an entry against the catalog's schema, naming each problem's field. */
function validate(ctx: Context, raw: Record<string, unknown>, slug: string, domain: string): BrokerEntry {
  const parsed = brokerSchema.safeParse({ ...raw, slug, domain });
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
    // Entries hold no personal values, so the message can name each problem; the form marks the first.
    throw new PdError("invalid_entry", problems.map((p) => `${p.path || "entry"}: ${p.message}`).join("; "), {
      problems,
      field: problems[0]!.path,
    });
  }
  const entry = parsed.data;
  if (entry.parent) {
    const parent = ctx.db.select().from(broker).where(eq(broker.slug, entry.parent)).get();
    if (!parent?.inCatalog || entry.parent === slug) {
      throw new PdError("invalid_entry", `parent "${entry.parent}" isn't another site in the catalog.`, {
        problems: [{ path: "parent", message: "not in the catalog" }],
      });
    }
    if (entry.opt_out.method === "parent" && parent.optOutMethod === "parent") {
      throw new PdError(
        "invalid_entry",
        `${parent.name} opts out through its own parent; pick the site that has the opt-out.`,
        {
          problems: [{ path: "parent", message: "has no opt-out of its own" }],
        },
      );
    }
  }
  if (slug && entry.opt_out.method === "parent") {
    const child = ctx.db
      .select({ name: broker.name })
      .from(broker)
      .where(and(eq(broker.parentSlug, slug), eq(broker.optOutMethod, "parent"), eq(broker.inCatalog, true)))
      .get();
    if (child) {
      throw new PdError(
        "invalid_entry",
        `${child.name} opts out through this site, so it needs an opt-out of its own.`,
        {
          problems: [{ path: "opt_out.method", message: "other sites opt out through this one" }],
        },
      );
    }
  }
  return entry;
}

/** A site the catalog already covers (its domain, or a brand its opt-out covers), if any. */
function coveredBy(ctx: Context, domain: string): BrokerRow | undefined {
  return ctx.db
    .select()
    .from(broker)
    .where(eq(broker.inCatalog, true))
    .all()
    .find(
      (b) =>
        onDomain(domain, b.domain) ||
        onDomain(b.domain, domain) ||
        (entryOf(b).covers ?? []).some((d) => onDomain(domain, d)),
    );
}

/**
 * The row of a site the catalog doesn't cover yet, if a search or the watch
 * found it; refused when the catalog already covers the domain.
 */
function outsideRow(ctx: Context, domain: string): BrokerRow | undefined {
  const covered = coveredBy(ctx, domain);
  if (covered) {
    throw new PdError(
      "already_in_catalog",
      `${domain} is already covered by ${covered.name} (${covered.domain}). Edit that entry instead.`,
      { slug: covered.slug, field: "domain" },
    );
  }
  return ctx.db
    .select()
    .from(broker)
    .where(and(eq(broker.domain, domain), eq(broker.catalogVersion, OFF_CATALOG_VERSION)))
    .get();
}

function siteDomain(raw: unknown): string {
  const domain = siteOf(String(raw ?? "").trim());
  if (!domain) {
    throw new PdError("invalid_entry", "Give the site's domain, like example.com.", {
      problems: [{ path: "domain", message: "a bare domain like example.com" }],
    });
  }
  return domain;
}

/**
 * A site outside the catalog becomes this install's own entry: agents search
 * and opt out there from now on, its open "not in the catalog" questions
 * become match reviews, and questions about adding it are settled.
 */
function adopt(tx: Tx, b: BrokerRow, why: string, stamp: string) {
  reopenAsMatchReview(tx, b.slug, why);
  settleSiteQuestions(tx, b.slug, { doneAt: stamp });
}

/**
 * Adds a site (no slug) or saves a site's entry (slug). An edit of a shipped
 * entry is kept as the person's own until they reset it. The slug and domain
 * of an existing site don't change; a new site's slug is made from its domain,
 * apart from any shipped slug, so a later release can't collide with it.
 */
export function saveCatalogEntry(
  ctx: Context,
  slug: string | undefined,
  input: EntryInput,
  now = new Date(),
  dir = defaultBrokersDir(),
) {
  requirePerson(ctx.actor, "change the broker catalog");
  const raw = readInput(input);
  let row = slug ? rowOf(ctx, slug) : undefined;
  if (!row) {
    const domain = siteDomain(raw.domain);
    row = outsideRow(ctx, domain);
    if (!row) {
      const entry = validate(ctx, raw, offCatalogSlug(domain), domain);
      const stamp = now.toISOString();
      ctx.db
        .insert(broker)
        .values({
          ...placeholderRow(domain),
          ...entryColumns(entry),
          catalogVersion: LOCAL_DRAFT_VERSION,
          inCatalog: true,
          updatedAt: stamp,
        })
        .run();
      audit(ctx.db, ctx.actor, "catalog.add", "broker", entry.slug, { domain });
      return catalogEntry(ctx, entry.slug);
    }
  }
  const b = row;
  const entry = validate(ctx, raw, b.slug, b.domain);
  const source = sourceOf(b);
  const stamp = now.toISOString();
  ctx.db.transaction((tx) => {
    const set = { ...entryColumns(entry), updatedAt: stamp };
    if (source === "outside") {
      tx.update(broker)
        .set({ ...set, catalogVersion: LOCAL_DRAFT_VERSION, inCatalog: true, draftStatus: null })
        .where(eq(broker.slug, b.slug))
        .run();
      adopt(tx, b, `${entry.name} is in the catalog now, so an agent can opt out there.`, stamp);
    } else if (source === "local") {
      tx.update(broker).set(set).where(eq(broker.slug, b.slug)).run();
    } else {
      // Saved as shipped (unchanged, or changed back): it follows the shipped file again.
      // Otherwise it's an edit, remembered against the version it was first edited from,
      // so a later release's change keeps showing until the person resets it.
      const shipped = loadCatalog(dir).brokers.find((x) => x.slug === b.slug);
      const same = shipped && Bun.deepEquals(shipped, entry);
      tx.update(broker)
        .set({ ...set, editedFrom: same ? null : (b.editedFrom ?? b.catalogVersion) })
        .where(eq(broker.slug, b.slug))
        .run();
    }
    audit(tx, ctx.actor, source === "outside" ? "catalog.add" : "catalog.edit", "broker", b.slug, { source });
  });
  return catalogEntry(ctx, b.slug);
}

/** Drops a person's edit of a shipped entry: the shipped file's entry is used again. */
export function resetCatalogEntry(ctx: Context, slug: string, dir = defaultBrokersDir(), now = new Date()) {
  requirePerson(ctx.actor, "change the broker catalog");
  const b = rowOf(ctx, slug);
  if (!b.editedFrom) throw new PdError("not_edited", `${b.name} is as shipped; there's nothing to reset.`);
  const shipped = loadCatalog(dir).brokers.find((x) => x.slug === slug);
  if (!shipped) throw new PdError("broker_not_found", `${slug} isn't in the shipped catalog.`);
  ctx.db
    .update(broker)
    .set({
      ...entryColumns(shipped),
      catalogVersion: entryVersion(dir, shipped),
      editedFrom: null,
      updatedAt: now.toISOString(),
    })
    .where(eq(broker.slug, slug))
    .run();
  audit(ctx.db, ctx.actor, "catalog.reset", "broker", slug);
  return catalogEntry(ctx, slug);
}

/**
 * Removes one of this install's own entries. A site with history (pages,
 * searches, opt-outs, tasks) goes back to being a site outside the catalog,
 * handled by hand and not drafted again; one without is deleted. Shipped
 * entries can't be removed, only edited.
 */
export function removeCatalogEntry(ctx: Context, slug: string, now = new Date()) {
  requirePerson(ctx.actor, "change the broker catalog");
  const b = rowOf(ctx, slug);
  if (sourceOf(b) !== "local") {
    throw new PdError("not_local", "Only sites added on this install can be removed. Shipped ones can be edited.");
  }
  const child = ctx.db.select().from(broker).where(eq(broker.parentSlug, slug)).get();
  if (child) {
    throw new PdError("has_children", `${child.name} names this site as its parent. Change that entry first.`);
  }
  // Web jobs let go of a deleted site on their own (set null).
  const used = [listing, scan, removalRequest, task, mailMessage].some(
    (t) => ctx.db.select({ s: t.brokerSlug }).from(t).where(eq(t.brokerSlug, slug)).limit(1).get() !== undefined,
  );
  ctx.db.transaction((tx) => {
    if (used) {
      tx.update(broker)
        .set({
          catalogVersion: OFF_CATALOG_VERSION,
          inCatalog: false,
          draftStatus: "rejected",
          entry: {},
          updatedAt: now.toISOString(),
        })
        .where(eq(broker.slug, slug))
        .run();
    } else tx.delete(broker).where(eq(broker.slug, slug)).run();
    audit(tx, ctx.actor, "catalog.remove", "broker", slug, { kept: used });
  });
  return { slug, removed: !used, keptAsOutside: used };
}

/** Marks a site outside the catalog for an agent to draft. Inside a task's answer too. */
export function requestDraftTx(tx: Tx, slug: string, stamp: string) {
  tx.update(broker)
    .set({ draftStatus: "requested", updatedAt: stamp })
    .where(
      and(
        eq(broker.slug, slug),
        eq(broker.catalogVersion, OFF_CATALOG_VERSION),
        or(isNull(broker.draftStatus), inArray(broker.draftStatus, ["rejected", "requested"])),
      ),
    )
    .run();
}

/**
 * Asks an agent to draft a site's entry: by slug for a site already outside
 * the catalog, or by domain for a new one. The draft comes back as a "Use this
 * draft?" question, the same as for a site a web search found.
 */
export function requestCatalogDraft(ctx: Context, site: { slug?: string; domain?: string }, now = new Date()) {
  requirePerson(ctx.actor, "ask for a draft");
  // By domain, a site found before keeps its row; refused if the catalog covers it.
  const domain = site.slug ? "" : siteDomain(site.domain);
  const b = rowOf(
    ctx,
    site.slug ?? outsideRow(ctx, domain)?.slug ?? ctx.db.transaction((tx) => ensureOutsideSite(tx, domain)),
  );
  if (b.catalogVersion !== OFF_CATALOG_VERSION) {
    throw new PdError("already_in_catalog", `${b.name} is already in the catalog.`);
  }
  if (b.draftStatus === "pending") throw new PdError("draft_pending", `A draft for ${b.domain} is waiting for you.`);
  const stamp = now.toISOString();
  ctx.db.transaction((tx) => {
    requestDraftTx(tx, b.slug, stamp);
    settleSiteQuestions(tx, b.slug, { doneAt: stamp });
    audit(tx, ctx.actor, "catalog.draft_requested", "broker", b.slug);
  });
  return catalogEntry(ctx, b.slug);
}
