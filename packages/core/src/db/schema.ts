import { sql } from "drizzle-orm";
import { index, integer, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import type { BOT_CHECK_KINDS, BOT_CHECK_VENDORS } from "../captcha";
import type { ReplyAction } from "../follow-ups";
import type { ReplyMeaning } from "../reply-rules";

/**
 * The tables live in one local SQLite file. Personal values are encrypted per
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
  /** A redacted copy of a photo ID, sealed in the data folder. Sent only with approval or the auto-send setting. */
  idDocumentPath: text("id_document_path"),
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

/** "parent": the site has no opt-out of its own that works; its parent company's opt-out (`parent` in the catalog) removes it. */
export const OPT_OUT_METHODS = ["form", "email", "mail", "phone", "drop", "account", "parent"] as const;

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
  /**
   * For a site outside the catalog (found by web search or the new-broker
   * watch): "requested" when a person asked an agent to draft its entry,
   * "pending" while an agent-drafted entry waits for a person's OK, "rejected"
   * if they said no. Null for catalog entries and sites without a draft.
   */
  draftStatus: text("draft_status", { enum: ["requested", "pending", "rejected"] }),
  /**
   * A shipped catalog entry a person edited in the dashboard: the catalog_version
   * it was edited from. Its entry is theirs, and a catalog sync leaves it alone;
   * when the shipped file changes, catalog_version moves on and the two differ.
   * Null for entries as shipped and for this machine's own entries.
   */
  editedFrom: text("edited_from"),
  /** The whole validated catalog entry, so jobs can hand agents the search and opt-out details. */
  entry: text("entry", { mode: "json" }).$type<Record<string, unknown>>().notNull().default({}),
  updatedAt: now("updated_at"),
});

export const SCAN_RESULTS = ["found", "not_found", "blocked", "error"] as const;
/** A sweep looks for listings; a recheck visits submitted listings to see whether they're gone. */
export const SCAN_PURPOSES = ["sweep", "recheck"] as const;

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
    purpose: text("purpose", { enum: SCAN_PURPOSES }).notNull().default("sweep"),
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
    /** When the status last changed (null: unchanged since first seen). The board shows days in a lane from it. */
    statusChangedAt: text("status_changed_at"),
    /** When it last came back after it was removed, kept as its status moves on. The monthly message counts these. */
    reappearedAt: text("reappeared_at"),
  },
  (t) => [uniqueIndex("listing_person_url_idx").on(t.personId, t.urlHash)],
);

/** How an opt-out attempt ended. "needs_human" waits on a task; "refused" means the site turned the request down. */
export const REQUEST_RESULTS = [
  "submitted",
  "awaiting_confirmation",
  "needs_human",
  "refused",
  "blocked",
  "error",
  /** A person chose not to do the step this opt-out needed. Not set by agents. */
  "skipped",
] as const;
export type RequestResult = (typeof REQUEST_RESULTS)[number];

/** What a recheck found after the turnaround. */
export const REQUEST_OUTCOMES = ["removed", "still_listed"] as const;

/**
 * One opt-out attempt: an agent's job while it runs, then the record of what
 * was sent. Brokers people can't search (marketing data) get requests with no
 * listing.
 */
export const removalRequest = sqliteTable(
  "removal_request",
  {
    id: id(),
    personId: text("person_id")
      .notNull()
      .references(() => person.id, { onDelete: "cascade" }),
    brokerSlug: text("broker_slug")
      .notNull()
      .references(() => broker.slug),
    listingId: text("listing_id").references(() => listing.id, { onDelete: "cascade" }),
    method: text("method", { enum: OPT_OUT_METHODS }).notNull(),
    agent: text("agent").notNull(),
    issuedAt: now("issued_at"),
    finishedAt: text("finished_at"),
    result: text("result", { enum: REQUEST_RESULTS }),
    submittedAt: text("submitted_at"),
    confirmationRef: text("confirmation_ref"),
    evidencePath: text("evidence_path"),
    legalBasis: text("legal_basis").notNull().default("voluntary"),
    /** When to recheck the listing. */
    dueBy: text("due_by"),
    outcome: text("outcome", { enum: REQUEST_OUTCOMES }),
    outcomeAt: text("outcome_at"),
  },
  (t) => [
    index("request_person_broker_idx").on(t.personId, t.brokerSlug),
    index("request_listing_idx").on(t.listingId),
  ],
);

/** Steps only a person can do. "manual" is a whole opt-out they file themselves (a letter, a call, their own account). */
export const TASK_KINDS = [
  "captcha",
  "phone",
  "id_upload",
  "approve",
  "review_match",
  "payment",
  "manual",
  /** Check by hand whether a listing is gone (sites agents can't open, like those behind an account). */
  "recheck",
  /** Something the person should know, like a removed listing coming back. Nothing to decide. */
  "notice",
  /** A page found by web search on a site the catalog doesn't cover. Agents can't opt out there; the person can. */
  "off_catalog",
  /** A one-time setup step, like turning on Google's "Results about you" alerts. */
  "setup",
  /** An agent drafted how to opt out of a site outside the catalog. Agents use it only once a person says so. */
  "draft_review",
  /** A site turned the agent's search away, so a person searches it and saves what they find. */
  "search",
  /** The new-broker watch found a site the catalog is missing. The person can ask an agent to draft it, or skip it. */
  "new_broker",
  /** An agent run is stuck on a bot check and waiting: the person passes it in the agent's live browser. */
  "take_over",
] as const;
export type TaskKind = (typeof TASK_KINDS)[number];

export const task = sqliteTable("task", {
  id: id(),
  kind: text("kind", { enum: TASK_KINDS }).notNull(),
  personId: text("person_id").references(() => person.id, { onDelete: "cascade" }),
  listingId: text("listing_id").references(() => listing.id, { onDelete: "cascade" }),
  brokerSlug: text("broker_slug").references(() => broker.slug),
  /** Set when the task is a step of an opt-out; finishing it finishes the request. */
  requestId: text("request_id").references(() => removalRequest.id),
  createdAt: now("created_at"),
  doneAt: text("done_at"),
  /** The person's answer, such as match, yes, done or skip. */
  decision: text("decision"),
  /** Set when the app closed the task itself because it stopped mattering (decision "moot"): why, in a plain sentence. */
  closedWhy: text("closed_why"),
  notes: text("notes"),
  /**
   * A CAPTCHA the agent couldn't pass, for a task made by a block: what it asked,
   * the answers tried, and the sealed picture of the first puzzle. No personal values.
   */
  captcha: text("captcha", { mode: "json" }).$type<TaskCaptcha>(),
  /** For a task made by a block: the UNBLOCK_PIPELINE it was blocked under. Older ones are retried. */
  pipeline: integer("pipeline"),
  /** For a task made by a block: each time the agent was turned away, newest last. */
  attempts: text("attempts", { mode: "json" }).$type<BlockAttempt[]>().notNull().default([]),
  /** For a take_over task: the agent run waiting on the person, whose browser they use. */
  runId: text("run_id"),
  /** For a take_over task: the job the agent was on. */
  jobId: text("job_id"),
  /** For a search task: a person used the agent's browser on the site, so it's tried again on the next run. */
  retrySoon: integer("retry_soon", { mode: "boolean" }).notNull().default(false),
});

export interface BlockAttempt {
  at: string;
  pipeline: number;
  result: "blocked" | "error";
  /** The CAPTCHA's kind and the answers tried, when it was one. */
  captcha?: { kind: TaskCaptcha["kind"]; tries: string[] };
  /** Whose bot check turned the agent away, and what kind it was, as the agent read the page. */
  check?: BotCheck;
}

export interface BotCheck {
  vendor: (typeof BOT_CHECK_VENDORS)[number];
  kind: (typeof BOT_CHECK_KINDS)[number];
}

export interface TaskCaptcha {
  kind: "text" | "pick_images" | "checkbox" | "other";
  prompt: string;
  tries: string[];
  /** Evidence path of the first puzzle's picture, sealed under the person's id. */
  picture?: string;
}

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
  // By id alone too: a run's jobs are looked up by id across kinds of job, every few seconds while it's watched.
  (t) => [index("event_entity_idx").on(t.entity, t.entityId), index("event_entity_id_idx").on(t.entityId)],
);

/**
 * Jobs that aren't about one person's broker search: a web search for a person (discover),
 * a look for brokers the catalog is missing (watch, household-wide), and a
 * draft of how to opt out of a site the web search found outside the catalog (draft).
 */
export const WEB_JOB_KINDS = ["discover", "watch", "draft"] as const;

export const webJob = sqliteTable(
  "web_job",
  {
    id: id(),
    kind: text("kind", { enum: WEB_JOB_KINDS }).notNull(),
    /** discover only. */
    personId: text("person_id").references(() => person.id, { onDelete: "cascade" }),
    /** draft only: the site outside the catalog being drafted. */
    brokerSlug: text("broker_slug").references(() => broker.slug, { onDelete: "set null" }),
    startedAt: now("started_at"),
    finishedAt: text("finished_at"),
    agent: text("agent").notNull(),
    result: text("result", { enum: SCAN_RESULTS }),
  },
  (t) => [index("web_job_kind_person_idx").on(t.kind, t.personId)],
);

/**
 * One agent run the app started, and the tokens its AI reported. The row
 * is made when the run starts; its MCP server adds each job it hands out, as
 * a kind and a person id, never personal values. Some AIs (a local server,
 * a run that was stopped) report no usage: usage_reported is then false and
 * the counts are 0.
 */
export const agentRun = sqliteTable(
  "agent_run",
  {
    id: id(),
    startedAt: text("started_at").notNull(),
    finishedAt: text("finished_at").notNull(),
    /** The audit actor the run's tools used, like "claude-code" or "openai-agent". */
    actor: text("actor").notNull(),
    /** The provider id from Settings > AI agent, like "claude" or "ollama". */
    provider: text("provider").notNull(),
    model: text("model"),
    usageReported: integer("usage_reported", { mode: "boolean" }).notNull(),
    /** Every input token, cached ones included. */
    inputTokens: integer("input_tokens").notNull().default(0),
    /** The part of inputTokens read from the provider's cache, which costs less. */
    cachedTokens: integer("cached_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    /** Only Claude Code reports a cost. */
    costUsd: real("cost_usd"),
    /** The jobs it took: the kind, for a person's job their id, and (since run logs) the job's id and site. */
    jobs: text("jobs", { mode: "json" })
      .$type<{ kind: string; personId: string | null; id?: string; broker?: string | null }[]>()
      .notNull()
      .default([]),
    /** running until it ends; then ok, timeout, stopped (a person stopped it) or error. */
    outcome: text("outcome", { enum: ["running", "ok", "timeout", "stopped", "error"] }).notNull(),
  },
  (t) => [index("agent_run_started_idx").on(t.startedAt)],
);

export const RUN_STEP_KINDS = ["thinking", "message", "tool_call", "tool_result", "note"] as const;
export type RunStepKind = (typeof RUN_STEP_KINDS)[number];

/**
 * An agent run's log, as it happens: the AI's thinking and messages, each
 * tool call and its result. `summary` is written from the tool's name and a
 * site's domain only, so it is safe to show; everything the AI or a tool said
 * is sealed in body_sealed, since it can hold a person's details.
 */
export const agentRunStep = sqliteTable(
  "agent_run_step",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    runId: text("run_id")
      .notNull()
      .references(() => agentRun.id, { onDelete: "cascade" }),
    at: now("at"),
    /** The job the agent was on, or null before its first job and after its last. */
    jobId: text("job_id"),
    kind: text("kind", { enum: RUN_STEP_KINDS }).notNull(),
    /** The tool's name without its server, like "browser_navigate". */
    tool: text("tool"),
    /** Pairs a tool call with its result. */
    callId: text("call_id"),
    summary: text("summary").notNull(),
    isError: integer("is_error", { mode: "boolean" }).notNull().default(false),
    bodySealed: text("body_sealed"),
  },
  (t) => [index("agent_run_step_run_idx").on(t.runId, t.id)],
);

/**
 * Data breaches an email of a person's was in, from Have I Been Pwned. Holds
 * the identifier's id, never the address, and public facts about the breach.
 */
export const breach = sqliteTable(
  "breach",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    personId: text("person_id")
      .notNull()
      .references(() => person.id, { onDelete: "cascade" }),
    /** Null once the address is removed: the breach stays on record, so it isn't announced again. */
    identifierId: text("identifier_id").references(() => identifier.id, { onDelete: "set null" }),
    /** HIBP's stable name for the breach, like "Adobe". */
    name: text("name").notNull(),
    title: text("title").notNull(),
    domain: text("domain"),
    breachDate: text("breach_date"),
    dataClasses: text("data_classes", { mode: "json" }).$type<string[]>().notNull().default([]),
    firstSeen: now("first_seen"),
  },
  (t) => [uniqueIndex("breach_identifier_name_idx").on(t.identifierId, t.name)],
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

/** How a confirm-email job ended. "superseded" means its lease ran out and it was handed out again. */
export const CONFIRM_RESULTS = ["confirmed", "blocked", "expired", "error", "superseded"] as const;

/**
 * A confirmation link found in the opt-out inbox, and the job that opens it.
 * Only the link is kept here (sealed); a broker's email itself is kept, sealed, in mail_message.
 */
export const emailConfirmation = sqliteTable(
  "email_confirmation",
  {
    id: id(),
    requestId: text("request_id")
      .notNull()
      .references(() => removalRequest.id, { onDelete: "cascade" }),
    linkSealed: text("link_sealed").notNull(),
    /** Keyed hash of the email's Message-ID, so one email never confirms two requests. */
    emailHash: text("email_hash").notNull(),
    foundAt: now("found_at"),
    issuedAt: text("issued_at"),
    agent: text("agent"),
    finishedAt: text("finished_at"),
    result: text("result", { enum: CONFIRM_RESULTS }),
  },
  (t) => [index("confirmation_request_idx").on(t.requestId)],
);

export const MESSAGE_CHANNELS = ["discord", "sms", "email"] as const;

export const message = sqliteTable("message", {
  id: id(),
  taskId: text("task_id").references(() => task.id, { onDelete: "set null" }),
  channel: text("channel", { enum: MESSAGE_CHANNELS }).notNull(),
  sentAt: now("sent_at"),
  /** The message's id on the channel, such as a Discord message id, so replies can be matched. */
  externalId: text("external_id"),
  bodySealed: text("body_sealed"),
  replyTextSealed: text("reply_text_sealed"),
  repliedAt: text("replied_at"),
  /** Set when the task's message is sent again (resend, or a new channel); the row stays as history. */
  supersededAt: text("superseded_at"),
  /** The monthly results message only: the month it covers, like "2026-12". One row a month, with no task. */
  month: text("month").unique(),
  /** The monthly message only: why it didn't go, or didn't reach everyone, in plain words. */
  problem: text("problem"),
});

export const MAIL_DIRECTIONS = ["sent", "received"] as const;

/**
 * Email between a person's opt-out inbox and a broker, for the Email page:
 * the opt-out emails the app sent, replies typed in the dashboard, and mail
 * the inbox received from a broker (or in reply to one of those). Other mail
 * in the inbox is never kept. Everything readable is sealed; a thread is a
 * person and a broker.
 */
export const mailMessage = sqliteTable(
  "mail_message",
  {
    id: id(),
    personId: text("person_id")
      .notNull()
      .references(() => person.id, { onDelete: "cascade" }),
    brokerSlug: text("broker_slug")
      .notNull()
      .references(() => broker.slug),
    /** The opt-out this email is about, when it's known. */
    requestId: text("request_id").references(() => removalRequest.id, { onDelete: "set null" }),
    direction: text("direction", { enum: MAIL_DIRECTIONS }).notNull(),
    /** Sent, or when the mail server received it. */
    at: text("at").notNull(),
    /** Keyed hash of the Message-ID, so an email read twice is kept once, and replies find their thread. */
    messageHash: text("message_hash").notNull(),
    /** The Message-ID itself, for a reply's In-Reply-To. */
    messageIdSealed: text("message_id_sealed").notNull(),
    fromSealed: text("from_sealed").notNull(),
    toSealed: text("to_sealed").notNull(),
    subjectSealed: text("subject_sealed").notNull(),
    /** The plain text only: a broker's HTML is never shown. */
    bodySealed: text("body_sealed").notNull(),
    /** Received only: a DKIM signature from the broker's own domain passed. */
    signed: integer("signed", { mode: "boolean" }).notNull().default(false),
    /** Received only: it answers an email the app sent, so it comes from whoever got that one. */
    answersOurs: integer("answers_ours", { mode: "boolean" }).notNull().default(false),
    /** Received only: what it says, as reply-reader.ts reads it. Null when it wasn't read (Broker Break was off). */
    meaning: text("meaning").$type<ReplyMeaning>(),
    /** The whole reading, which can name addresses and links. */
    readingSealed: text("reading_sealed"),
    /** Received only: what the app did about it (follow-ups.ts). Null when there was nothing to do. */
    action: text("action").$type<ReplyAction>(),
    /** Received mail starts unread; what the app sends starts read. */
    readAt: text("read_at"),
  },
  (t) => [
    uniqueIndex("mail_person_hash_idx").on(t.personId, t.messageHash),
    index("mail_thread_idx").on(t.personId, t.brokerSlug, t.at),
  ],
);

/** Where a letter to a company stands. */
export const CASE_STATES = [
  /** A letter went, and nothing came back yet. */
  "waiting",
  /** They said they got it. */
  "received",
  /** The app answered what they asked for or objected to. */
  "answered",
  "reminded",
  /** The last letter before it's closed, for people whose state law lets them complain. */
  "final_notice",
  /** An agent fills in their form instead. */
  "form",
  "closed",
] as const;
export type CaseState = (typeof CASE_STATES)[number];

/** How a case ended. */
export const CASE_OUTCOMES = [
  /** They say they deleted it. */
  "deleted",
  /** They say they stopped selling or showing it, and keep something. */
  "opted_out",
  "no_record",
  "refused",
  "no_answer",
  /** Their form took the request, and they have no address to ask how it went. */
  "form_filed",
  /** No address or form of theirs works. */
  "unreachable",
] as const;
export type CaseOutcome = (typeof CASE_OUTCOMES)[number];

/**
 * One request to one company for one person, from the first letter to its end:
 * replies, answers, reminders and the final notice all belong to it. It moves
 * by itself (follow-ups.ts); nothing here waits on anyone in the household.
 */
export const privacyCase = sqliteTable(
  "privacy_case",
  {
    id: id(),
    personId: text("person_id")
      .notNull()
      .references(() => person.id, { onDelete: "cascade" }),
    brokerSlug: text("broker_slug")
      .notNull()
      .references(() => broker.slug),
    /** The opt-out its first letter was recorded as. */
    requestId: text("request_id").references(() => removalRequest.id, { onDelete: "set null" }),
    /** Printed in every letter, like BB-7K2M9Q4X, so a reply finds its case. */
    ref: text("ref").notNull(),
    state: text("state", { enum: CASE_STATES }).notNull().default("waiting"),
    outcome: text("outcome", { enum: CASE_OUTCOMES }),
    /** The company's address letters go to. */
    toAddress: text("to_address"),
    /** The page an agent fills in, when they only take requests there. */
    formUrl: text("form_url"),
    /** Their number for the request. */
    theirRefSealed: text("their_ref_sealed"),
    /** Other companies at the same address this one letter covers. */
    alsoFor: text("also_for", { mode: "json" }).$type<string[]>().notNull().default([]),
    /** Letters sent after the first, by kind, so none goes twice. */
    sent: text("sent", { mode: "json" }).$type<string[]>().notNull().default([]),
    openedAt: text("opened_at").notNull(),
    /** When the app does its next step if nothing comes first. */
    nextAt: text("next_at"),
    closedAt: text("closed_at"),
    /** A complaint to the state's regulator is written and ready to read. Never filed by the app. */
    complaintAt: text("complaint_at"),
    updatedAt: now("updated_at"),
  },
  (t) => [
    index("case_person_broker_idx").on(t.personId, t.brokerSlug),
    uniqueIndex("case_ref_idx").on(t.ref),
    index("case_next_idx").on(t.nextAt),
  ],
);
