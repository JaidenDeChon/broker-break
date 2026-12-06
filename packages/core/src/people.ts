import { and, eq, sql } from "drizzle-orm";
import { audit } from "./audit";
import type { Context } from "./context";
import { IDENTIFIER_KINDS, type IdentifierKind, identifier, person } from "./db/schema";
import { PdError } from "./errors";
import { newId } from "./ids";
import { requireEnabledJurisdiction } from "./jurisdictions";

/** Context strings bind each sealed value to its column. */
const CTX = {
  displayName: "person.display_name",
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
  if (!displayName) throw new PdError("invalid_person", "A person needs a display name.");
  const jurisdiction = requireEnabledJurisdiction(input.jurisdiction);
  const identifiers = (input.identifiers ?? []).map((i) => ({ ...i, value: normalizeIdentifier(i.kind, i.value) }));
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
  createdAt: string;
}

export function listPeople(ctx: Context): PersonSummary[] {
  const rows = ctx.db.select().from(person).orderBy(person.createdAt).all();
  const counts = ctx.db
    .select({ personId: identifier.personId, kind: identifier.kind, n: sql<number>`count(*)` })
    .from(identifier)
    .groupBy(identifier.personId, identifier.kind)
    .all();
  return rows.map((p) => ({
    id: p.id,
    displayName: ctx.vault.open(p.displayNameSealed, CTX.displayName),
    jurisdiction: p.jurisdiction,
    active: p.active,
    consentGivenAt: p.consentGivenAt,
    identifierCounts: Object.fromEntries(counts.filter((c) => c.personId === p.id).map((c) => [c.kind, c.n])),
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
    if (!changes.displayName.trim()) throw new PdError("invalid_person", "A person needs a display name.");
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
  const value = normalizeIdentifier(input.kind, input.value);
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

/** Deletes a person and, through cascades, their identifiers, listings, scans and tasks. */
export function removePerson(ctx: Context, id: string) {
  const res = ctx.db.delete(person).where(eq(person.id, id)).returning({ id: person.id }).all();
  if (res.length === 0) throw new PdError("person_not_found", `No person with id ${id}.`);
  audit(ctx.db, ctx.actor, "person.remove", "person", id);
  return { removed: id };
}
