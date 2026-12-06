import { desc } from "drizzle-orm";
import type { Db, Tx } from "./db";
import { event } from "./db/schema";
import { PdError } from "./errors";

/** Who did something: "cli", "dashboard", or an agent name like "claude-code". */
export type Actor = string;

/** Actors that stand for a person. Agents pass their own name with --actor. */
export const PERSON_ACTORS = ["cli", "dashboard", "discord", "sms"] as const;

/**
 * Refuses actions only a person may take, such as answering a task or
 * allowing an ID to be sent, when an agent asks. A guardrail against an
 * agent talked into approving its own work, not a security boundary: anyone
 * with a shell can claim any actor.
 */
export function requirePerson(actor: Actor, what: string): void {
  if (!(PERSON_ACTORS as readonly string[]).includes(actor)) {
    throw new PdError("person_only", `Only a person can ${what}.`);
  }
}

/**
 * Appends to the audit log. Record what happened and to which row, never the
 * decrypted values themselves.
 */
export function audit(
  db: Db | Tx,
  actor: Actor,
  action: string,
  entity: string,
  entityId?: string | null,
  details?: Record<string, unknown>,
) {
  db.insert(event)
    .values({ actor, action, entity, entityId: entityId ?? null, details: details ?? null })
    .run();
}

export function recentEvents(db: Db, limit = 50) {
  return db.select().from(event).orderBy(desc(event.id)).limit(limit).all();
}
