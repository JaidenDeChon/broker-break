import { eq, isNull, sql } from "drizzle-orm";
import { autopilotState } from "./autopilot";
import { connectionPause } from "./connection-block";
import type { Context } from "./context";
import { broker, listing, message, person, removalRequest, task } from "./db/schema";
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
  // Placeholders for sites outside the catalog (found by web search) aren't catalog sites.
  const brokers = ctx.db.select({ n: sql<number>`count(*)` }).from(broker).where(eq(broker.inCatalog, true)).get();
  // When listings, tasks, opt-outs or messages last changed, so an open dashboard knows to refresh. Reading
  // something (a reveal) isn't a change, so a refresh can't set off another.
  const lastChange =
    ctx.db
      .select({
        at: sql<string>`max(
        coalesce((select max(max(coalesce(${listing.statusChangedAt}, '')), max(${listing.firstSeen})) from ${listing}), ''),
        coalesce((select max(max(${task.createdAt}), max(coalesce(${task.doneAt}, ''))) from ${task}), ''),
        coalesce((select max(coalesce(${removalRequest.finishedAt}, ${removalRequest.issuedAt})) from ${removalRequest}), ''),
        coalesce((select max(${message.sentAt}) from ${message}), '')
      )`,
      })
      .from(sql`(select 1)`)
      .get()?.at || null;
  const activePeople = people.find((p) => p.active)?.n ?? 0;
  const inactivePeople = people.find((p) => !p.active)?.n ?? 0;
  return {
    vaultId: ctx.vault.id,
    /** Whether Broker Break runs by itself: on, off, or unset when nobody has chosen yet. */
    autopilot: autopilotState(ctx.db),
    dataDir: ctx.paths.dataDir,
    enabledJurisdictions: [...ENABLED_JURISDICTIONS],
    people: { active: activePeople, inactive: inactivePeople },
    brokers: brokers?.n ?? 0,
    listings: Object.fromEntries(listings.map((l) => [l.status, l.n])),
    openTasks: openTasks?.n ?? 0,
    lastChange,
    /** Set while sites keep blocking this connection's address and agents are paused (connection-block.ts). */
    connectionPaused: connectionPause(ctx.db, new Date()),
  };
}
