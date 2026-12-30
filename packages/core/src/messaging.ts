import { and, desc, eq, inArray, isNull, ne } from "drizzle-orm";
import { audit } from "./audit";
import type { Context } from "./context";
import { type MESSAGE_CHANNELS, message, person, task } from "./db/schema";
import { PdError } from "./errors";
import { newId } from "./ids";
import { completeTask, TASK_DECISIONS } from "./tasks";

/** The month whose results are going out right now, if any. Its row has no result yet, so it's neither sent nor failed. */
export const monthOnItsWay: { month: string | null } = { month: null };

/**
 * What the messaging channels (Discord, SMS) share: a task as a message,
 * reading an answer from a reply, and the message history.
 */

type Channel = (typeof MESSAGE_CHANNELS)[number];

/** Words people type, mapped to task answers; the first one a task takes wins. */
const SYNONYMS: Record<string, string | string[]> = {
  y: "yes",
  yes: "yes",
  yep: "yes",
  ok: "yes",
  n: "no",
  no: "no",
  nope: "no",
  done: "done",
  did: "done",
  sent: "done",
  skip: "skip",
  match: "match",
  "its me": "match",
  "that's me": "match",
  "thats me": "match",
  "not match": "not_match",
  "no match": "not_match",
  "not me": ["not_match", "not_me"],
  not_me: "not_me",
  use: "use",
  "dont use": "dont_use",
  "don't use": "dont_use",
  "do not use": "dont_use",
  dont_use: "dont_use",
  not_match: "not_match",
  removed: "removed",
  gone: "removed",
  "still listed": "still_listed",
  "still there": "still_listed",
  still_listed: "still_listed",
  "not listed": "not_listed",
  not_listed: "not_listed",
  "not there": ["not_listed", "removed"],
  none: "not_listed",
  nothing: "not_listed",
};

const ACKS = new Set(["ok", "okay", "k", "got it", "thanks", "thank you", "seen", "noted"]);

/** Reads an answer from a reply, given the answers this task takes. */
export function parseReply(text: string, allowed: readonly string[]): string | null {
  const t = text
    .toLowerCase()
    .replace(/[’]/g, "'")
    .replace(/[^a-z_' ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (allowed.includes(t)) return t;
  const answer = [SYNONYMS[t] ?? []].flat().find((a) => allowed.includes(a));
  if (answer) return answer;
  // A notice takes any acknowledgement.
  if (allowed.includes("ok") && (ACKS.has(t) || ["yes", "done"].includes(String(SYNONYMS[t])))) return "ok";
  return null;
}

const HUMAN_ANSWERS: Record<string, string> = {
  match: "match",
  not_match: "not match",
  not_me: "not me",
  dont_use: "don't use",
  still_listed: "still listed",
  found: "the listing links",
  not_listed: "not listed",
};

const humanAnswer = (d: string) => HUMAN_ANSWERS[d] ?? d;

export const answerList = (t: typeof task.$inferSelect, bold = false) =>
  TASK_DECISIONS[t.kind].map((d) => (bold ? `**${HUMAN_ANSWERS[d] ?? d}**` : (HUMAN_ANSWERS[d] ?? d))).join(" or ");

/** A task as a message: who, which site, the notes, and the answers it takes. */
export function compose(
  ctx: Context,
  t: typeof task.$inferSelect,
  opts: { markdown?: boolean; code?: number } = {},
): string {
  const markdown = opts.markdown ?? false;
  const p = t.personId ? ctx.db.select().from(person).where(eq(person.id, t.personId)).get() : undefined;
  const who = p ? ctx.vault.open(p.displayNameSealed, "person.display_name") : "Household";
  return [
    `${markdown ? `**${who}**` : who}${t.brokerSlug ? ` · ${t.brokerSlug}` : ""}`,
    t.notes ?? "",
    opts.code === undefined
      ? `Reply to this message with ${answerList(t, markdown)}.`
      : `Reply with ${opts.code} and ${answerList(t)}, like "${opts.code} ${humanAnswer(TASK_DECISIONS[t.kind].find((d) => d !== "found")!)}".`,
  ]
    .filter(Boolean)
    .join("\n");
}

/** Records a sent message, so a reply to it can be matched to its task. */
export function recordMessage(
  ctx: Context,
  channel: Channel,
  taskId: string,
  externalId: string,
  body: string,
  now: Date,
) {
  ctx.db
    .insert(message)
    .values({
      id: newId("msg"),
      taskId,
      channel,
      externalId,
      sentAt: now.toISOString(),
      bodySealed: ctx.vault.seal(body, "message.body"),
    })
    .run();
}

/** Open tasks with no current message on a channel, oldest first. */
export function unpostedTasks(ctx: Context, channel: Channel) {
  const posted = new Set(
    ctx.db
      .select({ t: message.taskId })
      .from(message)
      .where(and(eq(message.channel, channel), isNull(message.supersededAt)))
      .all()
      .map((r) => r.t),
  );
  return (
    ctx.db
      .select()
      .from(task)
      // A new broker to consider isn't urgent, and a watch can find many: those wait in the dashboard.
      .where(and(isNull(task.doneAt), ne(task.kind, "new_broker")))
      .orderBy(task.createdAt)
      .all()
      .filter((t) => !posted.has(t.id))
  );
}

/**
 * Stores a reply on its message and finishes the task with the answer in it.
 * Returns what to tell the person when that didn't work, or null.
 */
export function answerTask(
  ctx: Context,
  messageId: string,
  t: typeof task.$inferSelect,
  text: string,
  now: Date,
  /** The whole reply as written, when `text` is only the answer part of it. */
  whole = text,
): string | null {
  ctx.db
    .update(message)
    .set({ replyTextSealed: ctx.vault.seal(whole, "message.reply"), repliedAt: now.toISOString() })
    .where(eq(message.id, messageId))
    .run();
  // A search is answered with the listings' addresses.
  const urls =
    t.kind === "search" ? [...whole.matchAll(/https?:\/\/[^\s<>]+/g)].map((m) => m[0].replace(/[).,;:\]]+$/, "")) : [];
  const answer = urls.length ? "found" : parseReply(text, TASK_DECISIONS[t.kind]);
  if (!answer) return `I didn't catch that. Reply with ${answerList(t)}.`;
  try {
    completeTask(ctx, t.id, { decision: answer, urls, rechecks: false }, now);
  } catch (e) {
    return `That didn't work: ${(e as Error).message}`;
  }
  return null;
}

/** Messages for the Messages page: what was sent and the reply, newest first. */
export function listMessages(ctx: Context, limit = 200) {
  return ctx.db
    .select({ m: message, t: task })
    .from(message)
    .leftJoin(task, eq(task.id, message.taskId))
    .orderBy(desc(message.sentAt))
    .limit(limit)
    .all()
    .map(({ m, t }) => ({
      id: m.id,
      channel: m.channel,
      taskId: m.taskId,
      taskKind: t?.kind ?? null,
      taskDone: Boolean(t?.doneAt),
      personId: t?.personId ?? null,
      brokerSlug: t?.brokerSlug ?? null,
      sentAt: m.sentAt,
      body: m.bodySealed ? ctx.vault.open(m.bodySealed, "message.body") : null,
      reply: m.replyTextSealed ? ctx.vault.open(m.replyTextSealed, "message.reply") : null,
      repliedAt: m.repliedAt,
      superseded: Boolean(m.supersededAt),
      /** The monthly results message: the month it covers, whether it went out, and what went wrong. */
      month: m.month,
      sent: m.month === null || Boolean(m.externalId),
      sending: m.month !== null && m.month === monthOnItsWay.month,
      problem: m.month !== null && m.month === monthOnItsWay.month ? null : m.problem,
    }));
}

/** Marks messages as replaced, so their tasks are posted again; the old rows stay as history. */
export function supersede(ctx: Context, ids: string[]) {
  if (ids.length === 0) return;
  ctx.db.update(message).set({ supersededAt: new Date().toISOString() }).where(inArray(message.id, ids)).run();
}

/** Sends a task's message again on the next pass, on every channel. */
export function resendTaskMessage(ctx: Context, taskId: string) {
  const t = ctx.db.select().from(task).where(eq(task.id, taskId)).get();
  if (!t) throw new PdError("task_not_found", `No task ${taskId}.`);
  if (t.doneAt) throw new PdError("task_done", "That task is already done.");
  supersede(
    ctx,
    ctx.db
      .select({ id: message.id })
      .from(message)
      .where(and(eq(message.taskId, taskId), isNull(message.supersededAt)))
      .all()
      .map((m) => m.id),
  );
  audit(ctx.db, ctx.actor, "message.resend", "task", taskId);
  return { taskId, queued: true };
}
