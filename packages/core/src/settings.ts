import { and, eq } from "drizzle-orm";
import type { Db } from "./db";
import { settings } from "./db/schema";

export function getSetting<T>(db: Db, key: string, personId = ""): T | undefined {
  const row = db
    .select()
    .from(settings)
    .where(and(eq(settings.personId, personId), eq(settings.key, key)))
    .get();
  return row?.value as T | undefined;
}

export function setSetting(db: Db, key: string, value: unknown, personId = ""): void {
  db.insert(settings)
    .values({ personId, key, value })
    .onConflictDoUpdate({
      target: [settings.personId, settings.key],
      set: { value, updatedAt: new Date().toISOString() },
    })
    .run();
}
