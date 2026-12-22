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
 * While paused, one job an hour goes out as a test. A site that lets an
 * agent in ends the pause, and the sites blocked meanwhile are searched again
 * on the next run instead of a day later. The person answering the notice
 * (they changed the connection) makes the test due at once.
 */

/** Different sites in a row that must show an access-denied page before the queue pauses. */
export const BLOCKED_SITES_TO_PAUSE = 3;
/** While paused, one test job goes out this often. */
export const TEST_EVERY_MINUTES = 60;

const KEY = "connection.block";
/** Sites the notice names. */
const NAMED_SITES = 5;
/** How a notice is closed when a site let an agent in, rather than by the person. */
export const CONNECTION_OK = "connection_ok";

interface BlockState {
  /** Sites that showed an access-denied page in a row, oldest first. */
  sites: string[];
  /** When the queue paused. */
  pausedAt?: string;
  /** When the last test job went out. */
  testedAt?: string;
  /** The open notice that told the household; cleared once they answer it. */
  task?: string;
}

const read = (db: Db | Tx) => getSetting<BlockState>(db, KEY);

/** What one visit to a site found, as the job's report said. */
export interface SiteVisit {
  site: string;
  result: string;
  /** With needs_human: the step the site wanted. */
  step?: string;
  check?: BotCheck;
  /** When the job went out. */
  issuedAt: string;
}

/** Results that mean the site's pages loaded for the agent. */
const LET_IN = ["found", "not_found", "submitted", "awaiting_confirmation", "refused"];
/** needs_human steps an agent may report for a page it couldn't get past. */
const NOT_PAST = ["captcha", "manual"];

/**
 * Notes what one visit to a site found. Getting in ends a streak, or a pause
 * when the job went out after it began (one handed out before may have got in
 * before the block). An access-denied page adds to the streak. Anything else
 * (a CAPTCHA, a login wall, an error) is about the site and changes nothing.
 */
export function noteSiteVisit(ctx: Context, tx: Tx, v: SiteVisit, stamp: string) {
  const state = read(tx);
  const letIn = LET_IN.includes(v.result) || (v.result === "needs_human" && !NOT_PAST.includes(v.step ?? ""));
  if (letIn) {
    if (state && !(state.pausedAt && v.issuedAt < state.pausedAt)) endBlock(ctx, tx, state, stamp);
    return;
  }
  if (v.result !== "blocked" || v.check?.kind !== "blocked_page") return;
  const sites = [...(state?.sites ?? []).filter((s) => s !== v.site), v.site];
  const next: BlockState = { ...state, sites };
  if (!next.pausedAt && sites.length >= BLOCKED_SITES_TO_PAUSE) {
    next.pausedAt = stamp;
    next.testedAt = stamp;
    audit(tx, ctx.actor, "connection.paused", "connection", null, { sites });
  }
  // Told once per pause, and again if a test after the person's fix is blocked too.
  if (next.pausedAt && !next.task) next.task = addTask(tx, stamp, { kind: "notice", notes: noticeText(tx, sites) });
  setSetting(tx, KEY, next);
}

function noticeText(tx: Tx, slugs: string[]) {
  const names = tx
    .select({ slug: broker.slug, name: broker.name })
    .from(broker)
    .where(inArray(broker.slug, slugs))
    .all();
  const named = slugs.slice(-NAMED_SITES).map((s) => names.find((n) => n.slug === s)?.name ?? s);
  return [
    `${named.join(", ")} all showed the agent the same access-denied page ("Sorry, you have been blocked"), one after another.`,
    "When different sites block in a row like this, they're blocking this internet connection's address, not the agent, so agents have stopped visiting sites. They try one site an hour, and carry on by themselves once one lets them in.",
    "To check, open one of those sites in your own browser on the same network. If it blocks you too: turn off any VPN or proxy, or unplug the modem for about 10 minutes to get a new address, or ask your internet provider for one. Once you've changed the connection, answer Ok here and the next run tests a site straight away. Opt-outs that stopped at the block stay as cards for you.",
  ].join("\n\n");
}

function endBlock(ctx: Context, tx: Tx, state: BlockState, stamp: string, decision = CONNECTION_OK) {
  deleteSetting(tx, KEY);
  if (!state.pausedAt) return;
  if (state.task) {
    tx.update(task)
      .set({ doneAt: stamp, decision })
      .where(and(eq(task.id, state.task), isNull(task.doneAt)))
      .run();
  }
  // The sites that blocked during the pause are searched again on the next run.
  tx.update(task)
    .set({ retrySoon: true })
    .where(and(eq(task.kind, "search"), isNull(task.doneAt), inArray(task.brokerSlug, state.sites)))
    .run();
  audit(tx, ctx.actor, "connection.resumed", "connection", null, { pausedAt: state.pausedAt, decision });
}

/** How a notice is closed when a person chose to run anyway. */
export const RESUMED_BY_PERSON = "resumed_by_person";

/**
 * A person chose to run anyway ("Run anyway" on the Overview): the pause ends
 * as if a site had let an agent in, and the blocked sites are searched again.
 * If the connection is still blocked, the next BLOCKED_SITES_TO_PAUSE blocks
 * in a row pause it again, with a new notice. Returns whether it was paused.
 */
export function resumeConnection(ctx: Context, now = new Date()) {
  return ctx.db.transaction((tx) => {
    const state = read(tx);
    if (!state?.pausedAt) return false;
    endBlock(ctx, tx, state, now.toISOString(), RESUMED_BY_PERSON);
    return true;
  });
}

/** The person answered the notice (they changed the connection): the next run tests a site at once. */
export function answerNotice(tx: Tx, taskId: string) {
  const state = read(tx);
  if (state?.task !== taskId) return;
  setSetting(tx, KEY, { ...state, task: undefined, testedAt: new Date(0).toISOString() });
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
