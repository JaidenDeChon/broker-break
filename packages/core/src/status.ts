import { isNull, sql } from "drizzle-orm";
import type { Context } from "./context";
import { broker, listing, person, task } from "./db/schema";
import { ENABLED_JURISDICTIONS } from "./jurisdictions";

/** Counts for agents and people. Contains no personal values. */
export function status(ctx: Context) {
  const people = ctx.db
    .select({ active: person.active, n: sql<number>`count(*)` })
    .from(person)
    .groupBy(person.active)
    .all();
  const listings = ctx.db
    .select({ status: listing.status, n: sql<number>`count(*)` })
    .from(listing)
    .groupBy(listing.status)
    .all();
  const openTasks = ctx.db.select({ n: sql<number>`count(*)` }).from(task).where(isNull(task.doneAt)).get();
  const brokers = ctx.db.select({ n: sql<number>`count(*)` }).from(broker).get();
  const activePeople = people.find((p) => p.active)?.n ?? 0;
  const inactivePeople = people.find((p) => !p.active)?.n ?? 0;
  return {
    vaultId: ctx.vault.id,
    dataDir: ctx.paths.dataDir,
    enabledJurisdictions: [...ENABLED_JURISDICTIONS],
    people: { active: activePeople, inactive: inactivePeople },
    brokers: brokers?.n ?? 0,
    listings: Object.fromEntries(listings.map((l) => [l.status, l.n])),
    openTasks: openTasks?.n ?? 0,
  };
}
