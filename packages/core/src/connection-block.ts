import { and, eq, inArray, isNull } from "drizzle-orm";
import { audit } from "./audit";
import type { Context } from "./context";
import type { Db, Tx } from "./db";
import { type BotCheck, broker, task } from "./db/schema";
import { addTask } from "./job-common";
import { deleteSetting, getSetting, setSetting } from "./settings";

/**
 * When several different sites in a row show the agent an access-denied page
 * ("Sorry, you have been blocked"), the sites aren't the problem: the address
 * of this internet connection is. Its IP has a bad reputation (a VPN, a shared
 * or recycled address), and every site behind the same firewall vendor turns
 * it away, a person's own browser included. Trying more sites only adds
 * blocks, so the queue pauses and the household is told once.
 *
 * While paused, one job an hour goes out as a test. Any site that lets an
 * agent in ends the pause; so does the person answering the notice, once
 * they've changed the connection. Then the sites blocked meanwhile are
 * searched again on the next run instead of a day later.
 */

/** Different sites in a row that must show an access-denied page before the queue pauses. */
export const BLOCKED_SITES_TO_PAUSE = 3;
/** While paused, one test job goes out this often. */
export const TEST_EVERY_MINUTES = 60;

const KEY = "connection.block";
/** Sites kept in the record; enough to name a few in the notice. */
const KEEP_SITES = 10;

interface BlockState {
  /** Sites that showed an access-denied page in a row, oldest first. */
  sites: string[];
  /** When the queue paused. */
  pausedAt?: string;
  /** When the last test job went out. */
  testedAt?: string;
  /** The notice that told the household. */
  task?: string;
}

const read = (db: Db | Tx) => getSetting<BlockState>(db, KEY);

/**
 * Notes what one visit to a site found. Getting in (any result but blocked or
 * error) ends a streak or a pause; an access-denied page adds to the streak;
 * anything else (a CAPTCHA, a login wall, an error) is about the site and
 * changes nothing.
 */
export function noteSiteVisit(
  ctx: Context,
  tx: Tx,
  site: string,
  result: string,
  check: BotCheck | undefined,
  stamp: string,
) {
  const state = read(tx);
  if (result !== "blocked" && result !== "error") {
    if (state) endBlock(ctx, tx, state, stamp, "site_let_in");
    return;
  }
  if (result !== "blocked" || check?.kind !== "blocked_page") return;
  const sites = [...(state?.sites ?? []).filter((s) => s !== site), site].slice(-KEEP_SITES);
  const next: BlockState = { ...state, sites };
  if (!next.pausedAt && sites.length >= BLOCKED_SITES_TO_PAUSE) {
    next.pausedAt = stamp;
    next.testedAt = stamp;
    next.task = addTask(tx, stamp, { kind: "notice", notes: noticeText(tx, sites) });
    audit(tx, ctx.actor, "connection.paused", "connection", null, { sites });
  }
  setSetting(tx, KEY, next);
}

function noticeText(tx: Tx, slugs: string[]) {
  const names = tx
    .select({ slug: broker.slug, name: broker.name })
    .from(broker)
    .where(inArray(broker.slug, slugs))
    .all();
  const named = slugs.map((s) => names.find((n) => n.slug === s)?.name ?? s);
  return [
    `${named.join(", ")} all showed the agent the same access-denied page ("Sorry, you have been blocked"), one after another.`,
    "When different sites block in a row like this, they're blocking this internet connection's address, not the agent, so agents have stopped visiting sites. They try one site an hour, and carry on by themselves once one lets them in.",
    "To check, open one of those sites in your own browser on the same network. If it blocks you too: turn off any VPN or proxy, or unplug the modem for about 10 minutes to get a new address, or ask your internet provider for one. Then mark this done, and agents try again on their next run.",
  ].join("\n\n");
}

function endBlock(ctx: Context, tx: Tx, state: BlockState, stamp: string, why: "site_let_in" | "person") {
  deleteSetting(tx, KEY);
  if (!state.pausedAt) return;
  if (state.task) {
    tx.update(task)
      .set({ doneAt: stamp, decision: "ok" })
      .where(and(eq(task.id, state.task), isNull(task.doneAt)))
      .run();
  }
  // The sites that blocked during the pause are searched again on the next run.
  if (state.sites.length) {
    tx.update(task)
      .set({ retrySoon: true })
      .where(and(eq(task.kind, "search"), isNull(task.doneAt), inArray(task.brokerSlug, state.sites)))
      .run();
  }
  audit(tx, ctx.actor, "connection.resumed", "connection", null, { why, pausedAt: state.pausedAt });
}

/** The person answered the notice: they changed the connection, so agents try again now. */
export function resumeAfterNotice(ctx: Context, tx: Tx, taskId: string, stamp: string) {
  const state = read(tx);
  if (state?.task === taskId) endBlock(ctx, tx, state, stamp, "person");
}

/** Whether the queue is paused, and if so whether a test job may go out now. */
export function connectionPause(db: Db | Tx, now: Date) {
  const state = read(db);
  if (!state?.pausedAt) return null;
  const nextTestAt = new Date(new Date(state.testedAt ?? state.pausedAt).getTime() + TEST_EVERY_MINUTES * 60_000);
  return {
    pausedAt: state.pausedAt,
    sites: state.sites,
    nextTestAt: nextTestAt.toISOString(),
    test: now >= nextTestAt,
  };
}

/** A test job went out while paused. */
export function markTested(db: Db | Tx, stamp: string) {
  const state = read(db);
  if (state?.pausedAt) setSetting(db, KEY, { ...state, testedAt: stamp });
}
