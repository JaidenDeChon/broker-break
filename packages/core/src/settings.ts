import { and, eq } from "drizzle-orm";
import type { Db, Tx } from "./db";
import { settings } from "./db/schema";

export function getSetting<T>(db: Db | Tx, key: string, personId = ""): T | undefined {
  const row = db
    .select()
    .from(settings)
    .where(and(eq(settings.personId, personId), eq(settings.key, key)))
    .get();
  return row?.value as T | undefined;
}

export function setSetting(db: Db | Tx, key: string, value: unknown, personId = ""): void {
  db.insert(settings)
    .values({ personId, key, value })
    .onConflictDoUpdate({
      target: [settings.personId, settings.key],
      set: { value, updatedAt: new Date().toISOString() },
    })
    .run();
}

export function deleteSetting(db: Db | Tx, key: string, personId = ""): void {
  db.delete(settings)
    .where(and(eq(settings.personId, personId), eq(settings.key, key)))
    .run();
}
