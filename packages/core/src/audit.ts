import { desc } from "drizzle-orm";
import type { Db, Tx } from "./db";
import { event } from "./db/schema";

/** Who did something: "cli", "dashboard", or an agent name like "claude-code". */
export type Actor = string;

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
