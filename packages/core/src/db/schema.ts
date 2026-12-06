import { sql } from "drizzle-orm";
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

/**
 * Ten tables in one local SQLite file. Personal values are encrypted per
 * field by the vault before they reach these tables, so the shapes are safe
 * to publish. Columns that hold sealed values end in "_sealed".
 */

const id = () => text("id").primaryKey();
const now = (name: string) => text(name).notNull().default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`);

export const person = sqliteTable("person", {
  id: id(),
  displayNameSealed: text("display_name_sealed").notNull(),
  jurisdiction: text("jurisdiction").notNull(),
  consentGivenAt: text("consent_given_at"),
  active: integer("active", { mode: "boolean" }).notNull().default(false),
  createdAt: now("created_at"),
  updatedAt: now("updated_at"),
});

/**
 * "city" is "Tempe, AZ": what people-search sites search and display. Full
 * addresses stay separate and are handed out only when a form needs one.
 */
export const IDENTIFIER_KINDS = ["name", "alias", "email", "phone", "address", "city", "dob", "relative"] as const;
export type IdentifierKind = (typeof IDENTIFIER_KINDS)[number];

export const identifier = sqliteTable(
  "identifier",
  {
    id: id(),
    personId: text("person_id")
      .notNull()
      .references(() => person.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: IDENTIFIER_KINDS }).notNull(),
    valueSealed: text("value_sealed").notNull(),
    isCurrent: integer("is_current", { mode: "boolean" }).notNull().default(true),
    validFrom: text("valid_from"),
    validTo: text("valid_to"),
    createdAt: now("created_at"),
  },
  (t) => [index("identifier_person_idx").on(t.personId)],
);

export const OPT_OUT_METHODS = ["form", "email", "mail", "phone", "drop", "account"] as const;

export const broker = sqliteTable("broker", {
  slug: text("slug").primaryKey(),
  name: text("name").notNull(),
  domain: text("domain").notNull(),
  category: text("category").notNull(),
  tier: integer("tier").notNull(),
  parentSlug: text("parent_slug"),
  optOutMethod: text("opt_out_method", { enum: OPT_OUT_METHODS }).notNull(),
  needsEmailConfirm: integer("needs_email_confirm", { mode: "boolean" }).notNull().default(false),
  needsId: integer("needs_id", { mode: "boolean" }).notNull().default(false),
  recheckDays: integer("recheck_days").notNull(),
  catalogVersion: text("catalog_version").notNull(),
  /** False once the broker leaves the catalog; kept only because history points at it. Never scanned again. */
  inCatalog: integer("in_catalog", { mode: "boolean" }).notNull().default(true),
  /** The whole validated catalog entry, so jobs can hand agents the search and opt-out details. */
  entry: text("entry", { mode: "json" }).$type<Record<string, unknown>>().notNull().default({}),
  updatedAt: now("updated_at"),
});

export const SCAN_RESULTS = ["found", "not_found", "blocked", "error"] as const;

export const scan = sqliteTable(
  "scan",
  {
    id: id(),
    personId: text("person_id")
      .notNull()
      .references(() => person.id, { onDelete: "cascade" }),
    brokerSlug: text("broker_slug")
      .notNull()
      .references(() => broker.slug),
    startedAt: now("started_at"),
    finishedAt: text("finished_at"),
    agent: text("agent").notNull(),
    result: text("result", { enum: SCAN_RESULTS }),
  },
  (t) => [index("scan_person_broker_idx").on(t.personId, t.brokerSlug)],
);

export const LISTING_STATUSES = [
  "found",
  "pending_approval",
  "submitted",
  "awaiting_confirmation",
  "removed",
  "reappeared",
  "needs_human",
  "failed",
  /** A person reviewed it and said it isn't them. Never opted out or asked about again. */
  "dismissed",
] as const;
export type ListingStatus = (typeof LISTING_STATUSES)[number];

export const listing = sqliteTable(
  "listing",
  {
    id: id(),
    personId: text("person_id")
      .notNull()
      .references(() => person.id, { onDelete: "cascade" }),
    brokerSlug: text("broker_slug")
      .notNull()
      .references(() => broker.slug),
    urlSealed: text("url_sealed").notNull(),
    /** sha256 of the normalized URL, so a listing can be found again without decrypting every row. */
    urlHash: text("url_hash").notNull(),
    matchedIdentifiers: text("matched_identifiers", { mode: "json" }).$type<string[]>().notNull().default([]),
    matchConfidence: integer("match_confidence"),
    snapshotPath: text("snapshot_path"),
    firstSeen: now("first_seen"),
    lastSeen: now("last_seen"),
    status: text("status", { enum: LISTING_STATUSES }).notNull().default("found"),
  },
  (t) => [uniqueIndex("listing_person_url_idx").on(t.personId, t.urlHash)],
);

export const removalRequest = sqliteTable("removal_request", {
  id: id(),
  listingId: text("listing_id")
    .notNull()
    .references(() => listing.id, { onDelete: "cascade" }),
  method: text("method", { enum: OPT_OUT_METHODS }).notNull(),
  submittedAt: text("submitted_at"),
  confirmationRef: text("confirmation_ref"),
  legalBasis: text("legal_basis").notNull().default("voluntary"),
  dueBy: text("due_by"),
  outcome: text("outcome"),
});

export const TASK_KINDS = ["captcha", "phone", "id_upload", "approve", "review_match", "payment"] as const;

export const task = sqliteTable("task", {
  id: id(),
  kind: text("kind", { enum: TASK_KINDS }).notNull(),
  personId: text("person_id").references(() => person.id, { onDelete: "cascade" }),
  listingId: text("listing_id").references(() => listing.id, { onDelete: "cascade" }),
  createdAt: now("created_at"),
  doneAt: text("done_at"),
  notes: text("notes"),
});

/** Append-only audit log. Never store decrypted personal values here. */
export const event = sqliteTable(
  "event",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    at: now("at"),
    actor: text("actor").notNull(),
    action: text("action").notNull(),
    entity: text("entity").notNull(),
    entityId: text("entity_id"),
    details: text("details", { mode: "json" }).$type<Record<string, unknown>>(),
  },
  (t) => [index("event_entity_idx").on(t.entity, t.entityId)],
);

/** Key/value settings. person_id "" means household-wide. */
export const settings = sqliteTable(
  "settings",
  {
    personId: text("person_id").notNull().default(""),
    key: text("key").notNull(),
    value: text("value", { mode: "json" }).notNull(),
    updatedAt: now("updated_at"),
  },
  (t) => [uniqueIndex("settings_scope_key_idx").on(t.personId, t.key)],
);

export const MESSAGE_CHANNELS = ["discord", "sms", "email"] as const;

export const message = sqliteTable("message", {
  id: id(),
  taskId: text("task_id").references(() => task.id, { onDelete: "set null" }),
  channel: text("channel", { enum: MESSAGE_CHANNELS }).notNull(),
  sentAt: now("sent_at"),
  bodySealed: text("body_sealed"),
  replyTextSealed: text("reply_text_sealed"),
  repliedAt: text("replied_at"),
});
