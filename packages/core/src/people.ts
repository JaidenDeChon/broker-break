import { and, eq, inArray, sql } from "drizzle-orm";
import { audit } from "./audit";
import type { Context } from "./context";
import {
  IDENTIFIER_KINDS,
  type IdentifierKind,
  identifier,
  listing,
  message,
  person,
  removalRequest,
  settings,
  task,
} from "./db/schema";
import { forField, PdError } from "./errors";
import { readEvidence, removeEvidence, removeEvidenceFor, storeEvidence, storeEvidenceBytes } from "./evidence";
import { newId } from "./ids";
import { requireEnabledJurisdiction } from "./jurisdictions";
import { getSetting, setSetting } from "./settings";

/** Context strings bind each sealed value to its column. */
const CTX = {
  displayName: "person.display_name",
  optOutEmail: "settings.optout_email",
  mailbox: "settings.optout_mailbox",
  identifier: (kind: IdentifierKind) => `identifier.value.${kind}`,
};

export interface IdentifierInput {
  kind: IdentifierKind;
  value: string;
  /** False for past addresses, old numbers and former names. Defaults to true. */
  current?: boolean;
}

export interface NewPerson {
  displayName: string;
  jurisdiction: string;
  /** The person said yes to being searched for and opted out. Required to be active. */
  consent: boolean;
  identifiers?: IdentifierInput[];
}

export function normalizeIdentifier(kind: IdentifierKind, raw: string): string {
  const value = raw.trim();
  if (!value) throw new PdError("invalid_identifier", `The ${kind} can't be empty.`);
  switch (kind) {
    case "email":
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
        throw new PdError("invalid_identifier", `"${value}" doesn't look like an email address.`);
      }
      return value.toLowerCase();
    case "phone": {
      const digits = value.replace(/\D/g, "");
      const us = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
      if (us.length !== 10) throw new PdError("invalid_identifier", "Phone numbers need 10 digits (US).");
      return `+1${us}`;
    }
    case "dob": {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value))) {
        throw new PdError("invalid_identifier", "Dates of birth use YYYY-MM-DD.");
      }
      return value;
    }
    case "city": {
      const m = value.match(/^(.+?),\s*([A-Za-z]{2})$/);
      if (!m) throw new PdError("invalid_identifier", 'Cities use "City, ST", like "Tempe, AZ".');
      return `${m[1]!.trim().replace(/\s+/g, " ")}, ${m[2]!.toUpperCase()}`;
    }
    default:
      return value.replace(/\s+/g, " ");
  }
}

export function parseIdentifierKind(kind: string): IdentifierKind {
  if ((IDENTIFIER_KINDS as readonly string[]).includes(kind)) return kind as IdentifierKind;
  throw new PdError("invalid_identifier_kind", `"${kind}" isn't an identifier kind.`, { allowed: IDENTIFIER_KINDS });
}

export function addPerson(ctx: Context, input: NewPerson) {
  const displayName = input.displayName.trim();
  if (!displayName) throw new PdError("invalid_person", "A person needs a display name.", { field: "displayName" });
  const jurisdiction = requireEnabledJurisdiction(input.jurisdiction);
  const identifiers = (input.identifiers ?? []).map((i, n) => ({
    ...i,
    value: forField(`identifiers.${n}`, () => normalizeIdentifier(i.kind, i.value)),
  }));
  const id = newId("per");
  const now = new Date().toISOString();

  ctx.db.transaction((tx) => {
    tx.insert(person)
      .values({
        id,
        displayNameSealed: ctx.vault.seal(displayName, CTX.displayName),
        jurisdiction,
        consentGivenAt: input.consent ? now : null,
        active: input.consent,
      })
      .run();
    for (const i of identifiers) {
      tx.insert(identifier)
        .values({
          id: newId("idf"),
          personId: id,
          kind: i.kind,
          valueSealed: ctx.vault.seal(i.value, CTX.identifier(i.kind)),
          isCurrent: i.current ?? true,
        })
        .run();
    }
  });
  audit(ctx.db, ctx.actor, "person.add", "person", id, {
    jurisdiction,
    consent: input.consent,
    identifierKinds: identifiers.map((i) => i.kind),
  });
  return getPerson(ctx, id, { reveal: false });
}

export interface PersonSummary {
  id: string;
  displayName: string;
  jurisdiction: string;
  active: boolean;
  consentGivenAt: string | null;
  identifierCounts: Partial<Record<IdentifierKind, number>>;
  hasIdDocument: boolean;
  hasOptOutEmail: boolean;
  hasMailbox: boolean;
  createdAt: string;
}

export function listPeople(ctx: Context): PersonSummary[] {
  const rows = ctx.db.select().from(person).orderBy(person.createdAt).all();
  const counts = ctx.db
    .select({ personId: identifier.personId, kind: identifier.kind, n: sql<number>`count(*)` })
    .from(identifier)
    .groupBy(identifier.personId, identifier.kind)
    .all();
  const scoped = (key: string) =>
    new Set(
      ctx.db
        .select({ p: settings.personId })
        .from(settings)
        .where(eq(settings.key, key))
        .all()
        .map((r) => r.p),
    );
  const withOptOutEmail = scoped(OPT_OUT_EMAIL_KEY);
  const withMailbox = scoped(MAILBOX_KEY);
  return rows.map((p) => ({
    id: p.id,
    displayName: ctx.vault.open(p.displayNameSealed, CTX.displayName),
    jurisdiction: p.jurisdiction,
    active: p.active,
    consentGivenAt: p.consentGivenAt,
    identifierCounts: Object.fromEntries(counts.filter((c) => c.personId === p.id).map((c) => [c.kind, c.n])),
    hasIdDocument: Boolean(p.idDocumentPath),
    hasOptOutEmail: withOptOutEmail.has(p.id),
    hasMailbox: withMailbox.has(p.id),
    createdAt: p.createdAt,
  }));
}

export interface PersonDetail extends PersonSummary {
  identifiers: { id: string; kind: IdentifierKind; value?: string; current: boolean }[];
}

/**
 * One person. Identifier values are decrypted only with `reveal: true`, and
 * every reveal is written to the audit log.
 */
export function getPerson(ctx: Context, id: string, opts: { reveal: boolean }): PersonDetail {
  const summary = listPeople(ctx).find((p) => p.id === id);
  if (!summary) throw new PdError("person_not_found", `No person with id ${id}.`);
  const rows = ctx.db.select().from(identifier).where(eq(identifier.personId, id)).orderBy(identifier.createdAt).all();
  if (opts.reveal) audit(ctx.db, ctx.actor, "person.reveal", "person", id, { identifiers: rows.length });
  return {
    ...summary,
    identifiers: rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      current: r.isCurrent,
      ...(opts.reveal ? { value: ctx.vault.open(r.valueSealed, CTX.identifier(r.kind)) } : {}),
    })),
  };
}

export function editPerson(
  ctx: Context,
  id: string,
  changes: { displayName?: string; jurisdiction?: string; consent?: boolean; active?: boolean },
) {
  const existing = ctx.db.select().from(person).where(eq(person.id, id)).get();
  if (!existing) throw new PdError("person_not_found", `No person with id ${id}.`);

  const update: Partial<typeof person.$inferInsert> = { updatedAt: new Date().toISOString() };
  if (changes.displayName !== undefined) {
    if (!changes.displayName.trim()) {
      throw new PdError("invalid_person", "A person needs a display name.", { field: "displayName" });
    }
    update.displayNameSealed = ctx.vault.seal(changes.displayName.trim(), CTX.displayName);
  }
  if (changes.jurisdiction !== undefined) update.jurisdiction = requireEnabledJurisdiction(changes.jurisdiction);
  if (changes.consent === true && !existing.consentGivenAt) update.consentGivenAt = new Date().toISOString();
  if (changes.consent === false) {
    update.consentGivenAt = null;
    update.active = false;
  }
  if (changes.active !== undefined) {
    const hasConsent = changes.consent ?? Boolean(existing.consentGivenAt);
    if (changes.active && !hasConsent) {
      throw new PdError("consent_required", "Record the person's consent before making them active.");
    }
    update.active = changes.active;
  } else if (changes.consent === true) {
    update.active = true;
  }

  ctx.db.update(person).set(update).where(eq(person.id, id)).run();
  audit(ctx.db, ctx.actor, "person.edit", "person", id, {
    fields: Object.keys(changes).filter((k) => changes[k as keyof typeof changes] !== undefined),
  });
  return getPerson(ctx, id, { reveal: false });
}

export function addIdentifier(ctx: Context, personId: string, input: IdentifierInput) {
  getPerson(ctx, personId, { reveal: false });
  const value = forField("value", () => normalizeIdentifier(input.kind, input.value));
  const id = newId("idf");
  ctx.db
    .insert(identifier)
    .values({
      id,
      personId,
      kind: input.kind,
      valueSealed: ctx.vault.seal(value, CTX.identifier(input.kind)),
      isCurrent: input.current ?? true,
    })
    .run();
  audit(ctx.db, ctx.actor, "identifier.add", "person", personId, { identifierId: id, kind: input.kind });
  return { id, personId, kind: input.kind, current: input.current ?? true };
}

export function removeIdentifier(ctx: Context, personId: string, identifierId: string) {
  const res = ctx.db
    .delete(identifier)
    .where(and(eq(identifier.id, identifierId), eq(identifier.personId, personId)))
    .returning({ id: identifier.id })
    .all();
  if (res.length === 0) throw new PdError("identifier_not_found", `No identifier ${identifierId} on ${personId}.`);
  audit(ctx.db, ctx.actor, "identifier.remove", "person", personId, { identifierId });
  return { removed: identifierId };
}

/** Deletes a person, their sealed files and settings, and through cascades their identifiers, listings, scans, requests and tasks. */
export function removePerson(ctx: Context, id: string) {
  const owners = [
    id,
    ...ctx.db
      .select({ id: listing.id })
      .from(listing)
      .where(eq(listing.personId, id))
      .all()
      .map((r) => r.id),
    ...ctx.db
      .select({ id: removalRequest.id })
      .from(removalRequest)
      .where(eq(removalRequest.personId, id))
      .all()
      .map((r) => r.id),
  ];
  const res = ctx.db.transaction((tx) => {
    tx.delete(settings).where(eq(settings.personId, id)).run();
    // Messages about their tasks hold their display name; tasks cascade, messages would only lose the link.
    const taskIds = tx
      .select({ id: task.id })
      .from(task)
      .where(eq(task.personId, id))
      .all()
      .map((t) => t.id);
    if (taskIds.length) tx.delete(message).where(inArray(message.taskId, taskIds)).run();
    return tx.delete(person).where(eq(person.id, id)).returning({ id: person.id }).all();
  });
  if (res.length === 0) throw new PdError("person_not_found", `No person with id ${id}.`);
  for (const owner of owners) removeEvidenceFor(ctx, owner);
  audit(ctx.db, ctx.actor, "person.remove", "person", id);
  return { removed: id };
}

/* Opt-out email and redacted ID -------------------------------------------- */

const OPT_OUT_EMAIL_KEY = "optout.email";

/** The address opt-out forms get instead of the person's own: one alias per person. */
export function getOptOutEmail(ctx: Context, personId: string): string | undefined {
  const sealed = getSetting<string>(ctx.db, OPT_OUT_EMAIL_KEY, personId);
  return sealed ? ctx.vault.open(sealed, CTX.optOutEmail) : undefined;
}

/** The opt-out address as it's stored, or an error naming the optOutEmail field. */
export const checkOptOutEmail = (email: string) => forField("optOutEmail", () => normalizeIdentifier("email", email));

export function setOptOutEmail(ctx: Context, personId: string, email: string) {
  getPerson(ctx, personId, { reveal: false });
  const value = checkOptOutEmail(email);
  setSetting(ctx.db, OPT_OUT_EMAIL_KEY, ctx.vault.seal(value, CTX.optOutEmail), personId);
  audit(ctx.db, ctx.actor, "person.optout_email", "person", personId);
}

/*
 * A redacted ID is a photo or scan of a physical photo ID, like a driver's
 * license or state ID card, with the ID number, address and barcode covered
 * so only the name and photo show. A few broker sites want one before they
 * remove a listing.
 */

/** Largest redacted ID upload: a phone photo re-encoded by the dashboard is well under this. */
export const MAX_ID_IMAGE_BYTES = 10 * 1024 * 1024;

const ID_IMAGE_TYPES = [
  { ext: ".jpg", type: "image/jpeg", magic: (b: Uint8Array) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  {
    ext: ".png",
    type: "image/png",
    magic: (b: Uint8Array) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47,
  },
  {
    ext: ".webp",
    type: "image/webp",
    magic: (b: Uint8Array) =>
      String.fromCharCode(...b.subarray(0, 4)) === "RIFF" && String.fromCharCode(...b.subarray(8, 12)) === "WEBP",
  },
  {
    ext: ".pdf",
    type: "application/pdf",
    magic: (b: Uint8Array) => String.fromCharCode(...b.subarray(0, 5)) === "%PDF-",
  },
];

/** What kind of file a redacted ID is, from its first bytes, not its name. */
export function idFileType(bytes: Uint8Array): { ext: string; type: string } | undefined {
  const t = ID_IMAGE_TYPES.find((x) => x.magic(bytes));
  return t && { ext: t.ext, type: t.type };
}

/** Checks an uploaded ID's size and kind (by content). A photo still to be covered can't be a PDF. */
export function checkIdFile(bytes: Uint8Array, opts: { allowPdf?: boolean } = { allowPdf: true }) {
  if (bytes.byteLength === 0) throw new PdError("id_empty", "The upload was empty.");
  if (bytes.byteLength > MAX_ID_IMAGE_BYTES) throw new PdError("id_too_large", "The ID should be under 10 MB.");
  const t = idFileType(bytes);
  if (!t || (!opts.allowPdf && t.type === "application/pdf")) {
    throw new PdError(
      "id_type",
      opts.allowPdf ? "Upload the ID as a JPEG, PNG, WebP or PDF." : "Send a JPEG, PNG or WebP photo.",
    );
  }
  return t;
}

/** Stores a redacted ID from a file (pd person id set). It's sealed like evidence. */
export function setIdDocument(ctx: Context, personId: string, file: string) {
  return replaceIdDocument(ctx, personId, () => storeEvidence(ctx, file, personId));
}

/**
 * Stores a redacted ID uploaded through the dashboard or a phone. Only a
 * JPEG, PNG, WebP or PDF is taken, judged by its content.
 */
export function setIdDocumentBytes(ctx: Context, personId: string, bytes: Uint8Array) {
  const t = checkIdFile(bytes);
  return replaceIdDocument(ctx, personId, () => storeEvidenceBytes(ctx, bytes, t.ext, personId));
}

function replaceIdDocument(ctx: Context, personId: string, store: () => string) {
  const p = ctx.db.select().from(person).where(eq(person.id, personId)).get();
  if (!p) throw new PdError("person_not_found", `No person with id ${personId}.`);
  const stored = store();
  ctx.db.update(person).set({ idDocumentPath: stored }).where(eq(person.id, personId)).run();
  if (p.idDocumentPath) removeEvidence(ctx, p.idDocumentPath);
  audit(ctx.db, ctx.actor, "person.id_document.set", "person", personId);
  return { personId, hasIdDocument: true };
}

/** Decrypts the redacted ID on file so a person can look at it. Each look is logged. */
export function readIdDocument(ctx: Context, personId: string): { bytes: Uint8Array; type: string } {
  const p = ctx.db.select().from(person).where(eq(person.id, personId)).get();
  if (!p) throw new PdError("person_not_found", `No person with id ${personId}.`);
  if (!p.idDocumentPath) throw new PdError("id_document_not_found", "There's no redacted ID on file.");
  const bytes = readEvidence(ctx, p.idDocumentPath, personId);
  audit(ctx.db, ctx.actor, "person.id_document.view", "person", personId);
  return { bytes, type: idFileType(bytes)?.type ?? "application/octet-stream" };
}

export function removeIdDocument(ctx: Context, personId: string) {
  const p = ctx.db.select().from(person).where(eq(person.id, personId)).get();
  if (!p) throw new PdError("person_not_found", `No person with id ${personId}.`);
  if (p.idDocumentPath) removeEvidence(ctx, p.idDocumentPath);
  ctx.db.update(person).set({ idDocumentPath: null }).where(eq(person.id, personId)).run();
  audit(ctx.db, ctx.actor, "person.id_document.remove", "person", personId);
  return { personId, hasIdDocument: false };
}

/** IMAP login for the person's opt-out inbox. Only that inbox is ever read. */
export interface Mailbox {
  host: string;
  port: number;
  user: string;
  password: string;
  /** TLS from the start (port 993). False uses STARTTLS. */
  secure: boolean;
  /**
   * Where opt-out emails go out from, with the same login. Absent: the app
   * doesn't send mail for this person, and email opt-outs become tasks.
   */
  send?: { host: string; port: number; secure: boolean } | null;
}

const MAILBOX_KEY = "optout.mailbox";

export function getMailbox(ctx: Context, personId: string): Mailbox | undefined {
  const sealed = getSetting<string>(ctx.db, MAILBOX_KEY, personId);
  return sealed ? (JSON.parse(ctx.vault.open(sealed, CTX.mailbox)) as Mailbox) : undefined;
}

export const hasMailbox = (ctx: Context, personId: string) => Boolean(getSetting(ctx.db, MAILBOX_KEY, personId));

/** Everyone whose opt-out inbox is connected. */
export const peopleWithMailbox = (ctx: Context): string[] =>
  ctx.db
    .select({ id: settings.personId })
    .from(settings)
    .where(eq(settings.key, MAILBOX_KEY))
    .all()
    .map((r) => r.id);

/** Whether the app sends this person's email opt-outs itself. */
export const canSendMail = (ctx: Context, personId: string) => Boolean(getMailbox(ctx, personId)?.send);

/**
 * What the dashboard's inbox form shows: the opt-out address and where the
 * inbox is, never its password. Decrypting them is logged, like a reveal.
 */
export function getInbox(ctx: Context, personId: string) {
  getPerson(ctx, personId, { reveal: false });
  const box = getMailbox(ctx, personId);
  audit(ctx.db, ctx.actor, "person.inbox.reveal", "person", personId);
  return {
    optOutEmail: getOptOutEmail(ctx, personId) ?? null,
    mailbox: box
      ? { host: box.host, port: box.port, user: box.user, secure: box.secure, send: box.send ?? null }
      : null,
  };
}

/**
 * Saves the inbox. Without a password, the saved one is kept (the form never
 * has it), but only for the same server and user: it's never sent somewhere new.
 */
export function setMailbox(ctx: Context, personId: string, input: Omit<Mailbox, "password"> & { password?: string }) {
  getPerson(ctx, personId, { reveal: false });
  const before = getMailbox(ctx, personId);
  // Left out (as from the CLI), sending stays as it was for the same inbox; a new inbox starts with it off.
  const sameInbox = before?.host.toLowerCase() === input.host.toLowerCase() && before.user === input.user;
  const send = input.send === undefined ? (sameInbox ? (before?.send ?? null) : null) : input.send;
  // The password is kept only for the same servers and user: a new place to send it needs it typed again
  // (turning sending off sends it nowhere new).
  const same = sameInbox && (!send || before?.send?.host.toLowerCase() === send.host.toLowerCase());
  const mailbox: Mailbox = { ...input, send, password: input.password || (same ? before?.password : "") };
  const bad = (field: keyof Mailbox, message: string) => new PdError("invalid_mailbox", message, { field });
  if (!/^[a-z0-9.-]+$/i.test(mailbox.host)) throw bad("host", "The IMAP host should be a hostname.");
  if (!Number.isInteger(mailbox.port) || mailbox.port < 1 || mailbox.port > 65535) {
    throw bad("port", "The IMAP port should be a number like 993.");
  }
  if (!mailbox.user) throw bad("user", "The mailbox needs a user name.");
  if (mailbox.send) {
    if (!/^[a-z0-9.-]+$/i.test(mailbox.send.host)) throw bad("send", "The sending server should be a hostname.");
    if (!Number.isInteger(mailbox.send.port) || mailbox.send.port < 1 || mailbox.send.port > 65535) {
      throw bad("send", "The sending port should be a number like 465 or 587.");
    }
  }
  if (!mailbox.password) {
    throw bad(
      "password",
      before ? "Enter the password again for a new server or user." : "The mailbox needs a password.",
    );
  }
  setSetting(ctx.db, MAILBOX_KEY, ctx.vault.seal(JSON.stringify(mailbox), CTX.mailbox), personId);
  audit(ctx.db, ctx.actor, "person.mailbox.set", "person", personId, {
    host: mailbox.host,
    sendHost: mailbox.send?.host ?? null,
  });
  return { personId, hasMailbox: true };
}

export function removeMailbox(ctx: Context, personId: string) {
  getPerson(ctx, personId, { reveal: false });
  ctx.db
    .delete(settings)
    .where(and(eq(settings.personId, personId), eq(settings.key, MAILBOX_KEY)))
    .run();
  audit(ctx.db, ctx.actor, "person.mailbox.remove", "person", personId);
  return { personId, hasMailbox: false };
}

/**
 * Every personal value the household has on file, decrypted, for blanking
 * them out of text that is shown without "Show details" (an agent run's log).
 * Never returned to a client; not audited, since nothing is shown.
 */
export function householdValues(ctx: Context): { kind: IdentifierKind; value: string }[] {
  const out: { kind: IdentifierKind; value: string }[] = [];
  for (const p of ctx.db.select({ id: person.id, name: person.displayNameSealed }).from(person).all()) {
    out.push({ kind: "name", value: ctx.vault.open(p.name, CTX.displayName) });
    const email = getOptOutEmail(ctx, p.id);
    if (email) out.push({ kind: "email", value: email });
  }
  for (const r of ctx.db.select({ kind: identifier.kind, value: identifier.valueSealed }).from(identifier).all()) {
    out.push({ kind: r.kind, value: ctx.vault.open(r.value, CTX.identifier(r.kind)) });
  }
  return out;
}
