import { existsSync, readFileSync } from "node:fs";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { audit } from "./audit";
import type { Context } from "./context";
import { message, person, settings, task } from "./db/schema";
import { PdError } from "./errors";
import { newId } from "./ids";
import { getSetting, setSetting } from "./settings";
import { completeTask, TASK_DECISIONS } from "./tasks";

/**
 * Human steps over Discord. Each open task becomes one message in a channel
 * the household picks; replying to it with an answer ("done", "skip", "yes",
 * "no", "match", "not match", "removed", "still listed") finishes the task.
 * Only replies from the Discord users listed in the setup count. It uses the
 * Discord REST API and polls for replies, so it needs no gateway connection.
 * The bot needs View Channel, Send Messages, Read Message History and Add
 * Reactions in that channel, and the Message Content intent turned on.
 */

const API = "https://discord.com/api/v10";
const SETUP_KEY = "discord.setup";
const CURSOR_KEY = "discord.last_message_id";

export interface DiscordSetup {
  channelId: string;
  /** Discord user ids whose replies may answer tasks. */
  allowedUserIds: string[];
}

export interface DiscordMessage {
  id: string;
  content: string;
  author: { id: string; bot?: boolean };
  message_reference?: { message_id?: string };
}

/** The few Discord calls this needs. Tests pass a fake. */
export interface DiscordApi {
  send(channelId: string, content: string, replyTo?: string): Promise<{ id: string }>;
  /** Messages after a message id, oldest first. */
  messagesAfter(channelId: string, after?: string): Promise<DiscordMessage[]>;
  react(channelId: string, messageId: string, emoji: string): Promise<void>;
}

const SNOWFLAKE = /^\d{5,25}$/;

/** A Discord id for this moment, so the first pass reads only what comes after it. */
export function snowflakeAt(when: Date): string {
  return ((BigInt(when.getTime()) - 1420070400000n) << 22n).toString();
}

export function setDiscordSetup(ctx: Context, setup: DiscordSetup) {
  if (!SNOWFLAKE.test(setup.channelId)) throw new PdError("invalid_discord", "The channel id is a long number.");
  if (!setup.allowedUserIds.length || !setup.allowedUserIds.every((u) => SNOWFLAKE.test(u))) {
    throw new PdError("invalid_discord", "List at least one Discord user id (a long number) who may answer.");
  }
  const before = getDiscordSetup(ctx);
  if (before && before.channelId !== setup.channelId) {
    // A new channel: post open tasks there again, and start reading it fresh.
    ctx.db
      .delete(settings)
      .where(and(eq(settings.personId, ""), eq(settings.key, CURSOR_KEY)))
      .run();
    const open = new Set(
      ctx.db
        .select({ id: task.id })
        .from(task)
        .where(isNull(task.doneAt))
        .all()
        .map((t) => t.id),
    );
    supersede(
      ctx,
      ctx.db
        .select({ id: message.id, taskId: message.taskId })
        .from(message)
        .where(and(eq(message.channel, "discord"), isNull(message.supersededAt)))
        .all()
        .filter((m) => m.taskId && open.has(m.taskId))
        .map((m) => m.id),
    );
  }
  setSetting(ctx.db, SETUP_KEY, setup);
  audit(ctx.db, ctx.actor, "discord.setup", "settings", SETUP_KEY, { users: setup.allowedUserIds.length });
  return setup;
}

export const getDiscordSetup = (ctx: Context) => getSetting<DiscordSetup>(ctx.db, SETUP_KEY);

export function readDiscordToken(): string {
  const file = process.env.PD_DISCORD_TOKEN_FILE ?? "/run/secrets/discord_token";
  const token = process.env.DISCORD_BOT_TOKEN ?? (existsSync(file) ? readFileSync(file, "utf8").trim() : "");
  if (!token) {
    throw new PdError("discord_not_configured", "No Discord bot token. Save it to secrets/discord_token.", { file });
  }
  return token;
}

export function restApi(token: string, fetchImpl: typeof fetch = fetch): DiscordApi {
  const call = async (method: string, path: string, body?: unknown, retried = false): Promise<unknown> => {
    const res = await fetchImpl(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Bot ${token}`,
        "Content-Type": "application/json",
        "User-Agent": "DiscordBot (https://github.com/JaidenDeChon/broker-break, 0.1)",
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (res.status === 429 && !retried) {
      // Rate limited: wait as long as Discord asks (capped), then try once more.
      const wait = Number(((await res.json().catch(() => ({}))) as { retry_after?: number }).retry_after ?? 1);
      await Bun.sleep(Math.min(Math.max(wait, 0.1), 30) * 1000);
      return call(method, path, body, true);
    }
    if (!res.ok)
      throw new PdError("discord_error", `Discord answered ${res.status} for ${method} ${path.split("?")[0]}.`);
    return res.status === 204 ? null : res.json();
  };
  return {
    send: async (channelId, content, replyTo) =>
      (await call("POST", `/channels/${channelId}/messages`, {
        content,
        allowed_mentions: { parse: [] },
        ...(replyTo ? { message_reference: { message_id: replyTo, fail_if_not_exists: false } } : {}),
      })) as { id: string },
    messagesAfter: async (channelId, after) => {
      const list = (await call(
        "GET",
        `/channels/${channelId}/messages?limit=100${after ? `&after=${after}` : ""}`,
      )) as DiscordMessage[];
      return list.reverse();
    },
    react: async (channelId, messageId, emoji) => {
      await call("PUT", `/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}/@me`);
    },
  };
}

/** Words people type, mapped to task answers. */
const SYNONYMS: Record<string, string> = {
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
  "not me": "not_match",
  not_match: "not_match",
  removed: "removed",
  gone: "removed",
  "still listed": "still_listed",
  "still there": "still_listed",
  still_listed: "still_listed",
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
  const answer = SYNONYMS[t];
  if (answer && allowed.includes(answer)) return answer;
  // A notice takes any acknowledgement.
  if (allowed.includes("ok") && (ACKS.has(t) || answer === "yes" || answer === "done")) return "ok";
  return null;
}

const HUMAN_ANSWERS: Record<string, string> = {
  match: "match",
  not_match: "not match",
  still_listed: "still listed",
};

const answerList = (t: typeof task.$inferSelect, bold = false) =>
  TASK_DECISIONS[t.kind].map((d) => (bold ? `**${HUMAN_ANSWERS[d] ?? d}**` : (HUMAN_ANSWERS[d] ?? d))).join(" or ");

function compose(ctx: Context, t: typeof task.$inferSelect): string {
  const p = t.personId ? ctx.db.select().from(person).where(eq(person.id, t.personId)).get() : undefined;
  const who = p ? ctx.vault.open(p.displayNameSealed, "person.display_name") : "Household";
  return [
    `**${who}**${t.brokerSlug ? ` · ${t.brokerSlug}` : ""}`,
    t.notes ?? "",
    `Reply to this message with ${answerList(t, true)}.`,
  ]
    .filter(Boolean)
    .join("\n");
}

/** Sends a message about a task and records it, so a reply to it is matched to the task. */
async function post(
  ctx: Context,
  api: DiscordApi,
  channelId: string,
  taskId: string,
  body: string,
  now: Date,
  replyTo?: string,
) {
  const sent = await api.send(channelId, body, replyTo);
  ctx.db
    .insert(message)
    .values({
      id: newId("msg"),
      taskId,
      channel: "discord",
      externalId: sent.id,
      sentAt: now.toISOString(),
      bodySealed: ctx.vault.seal(body, "message.body"),
    })
    .run();
}

/**
 * One pass: read new replies and finish the tasks they answer, then post
 * every open task that has no message yet. The context's actor should be
 * "discord", one of the actors allowed to finish tasks. A message that fails
 * is skipped, not retried forever; a post that fails stops this pass's posts.
 */
export async function syncDiscord(ctx: Context, api: DiscordApi, now = new Date()) {
  const setup = getDiscordSetup(ctx);
  if (!setup) throw new PdError("discord_not_configured", "Run pd discord setup first.");
  const out = { posted: 0, answered: 0, ignored: 0, failed: 0 };
  // The first pass starts from now, so older chatter in the channel is never acted on.
  const cursor = getSetting<string>(ctx.db, CURSOR_KEY) ?? snowflakeAt(now);
  setSetting(ctx.db, CURSOR_KEY, cursor);

  for (const m of await api.messagesAfter(setup.channelId, cursor)) {
    try {
      await handleReply(ctx, api, setup, m, now, out);
    } catch {
      out.failed++;
    }
    setSetting(ctx.db, CURSOR_KEY, m.id);
  }

  const posted = new Set(
    ctx.db
      .select({ t: message.taskId })
      .from(message)
      .where(and(eq(message.channel, "discord"), isNull(message.supersededAt)))
      .all()
      .map((r) => r.t),
  );
  for (const t of ctx.db.select().from(task).where(isNull(task.doneAt)).orderBy(task.createdAt).all()) {
    if (posted.has(t.id)) continue;
    try {
      await post(ctx, api, setup.channelId, t.id, compose(ctx, t), now);
      out.posted++;
    } catch {
      out.failed++;
      break;
    }
  }
  if (out.posted || out.answered) audit(ctx.db, ctx.actor, "discord.sync", "message", null, out);
  return out;
}

async function handleReply(
  ctx: Context,
  api: DiscordApi,
  setup: DiscordSetup,
  m: DiscordMessage,
  now: Date,
  out: { answered: number; ignored: number },
) {
  if (m.author.bot) return;
  const ref = m.message_reference?.message_id;
  const msg = ref
    ? ctx.db
        .select()
        .from(message)
        .where(and(eq(message.channel, "discord"), eq(message.externalId, ref)))
        .get()
    : undefined;
  if (!msg?.taskId) return;
  const t = ctx.db.select().from(task).where(eq(task.id, msg.taskId)).get();
  if (!t || t.doneAt) return;
  if (!setup.allowedUserIds.includes(m.author.id)) {
    out.ignored++;
    return;
  }
  ctx.db
    .update(message)
    .set({ replyTextSealed: ctx.vault.seal(m.content, "message.reply"), repliedAt: now.toISOString() })
    .where(eq(message.id, msg.id))
    .run();
  const answer = parseReply(m.content, TASK_DECISIONS[t.kind]);
  if (!answer) {
    await post(ctx, api, setup.channelId, t.id, `I didn't catch that. Reply with ${answerList(t)}.`, now, m.id);
    return;
  }
  try {
    completeTask(ctx, t.id, { decision: answer }, now);
  } catch (e) {
    await post(ctx, api, setup.channelId, t.id, `That didn't work: ${(e as Error).message}`, now, m.id);
    return;
  }
  out.answered++;
  // The task is done either way; a missing Add Reactions permission shouldn't say otherwise.
  await api.react(setup.channelId, m.id, "✅").catch(() => {});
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
      sentAt: m.sentAt,
      body: m.bodySealed ? ctx.vault.open(m.bodySealed, "message.body") : null,
      reply: m.replyTextSealed ? ctx.vault.open(m.replyTextSealed, "message.reply") : null,
      repliedAt: m.repliedAt,
      superseded: Boolean(m.supersededAt),
    }));
}

/** Marks messages as replaced, so their tasks are posted again; the old rows stay as history. */
function supersede(ctx: Context, ids: string[]) {
  if (ids.length === 0) return;
  ctx.db.update(message).set({ supersededAt: new Date().toISOString() }).where(inArray(message.id, ids)).run();
}

/** Sends a task's message again on the next pass. */
export function resendTaskMessage(ctx: Context, taskId: string) {
  const t = ctx.db.select().from(task).where(eq(task.id, taskId)).get();
  if (!t) throw new PdError("task_not_found", `No task ${taskId}.`);
  if (t.doneAt) throw new PdError("task_done", "That task is already done.");
  supersede(
    ctx,
    ctx.db
      .select({ id: message.id })
      .from(message)
      .where(and(eq(message.taskId, taskId), eq(message.channel, "discord"), isNull(message.supersededAt)))
      .all()
      .map((m) => m.id),
  );
  audit(ctx.db, ctx.actor, "message.resend", "task", taskId);
  return { taskId, queued: true };
}
