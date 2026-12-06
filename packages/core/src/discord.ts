import { existsSync, readFileSync } from "node:fs";
import { and, eq, isNull } from "drizzle-orm";
import { audit } from "./audit";
import type { Context } from "./context";
import { message, person, task } from "./db/schema";
import { PdError } from "./errors";
import { newId } from "./ids";
import { getSetting, setSetting } from "./settings";
import { completeTask, TASK_DECISIONS } from "./tasks";

/**
 * Human steps over Discord. Each open task becomes one message in a channel
 * the household picks; replying to it with an answer ("done", "skip", "yes",
 * "no", "match", "not match", "removed", "still listed") finishes the task.
 * Only replies from the Discord users listed in the setup count. It uses the
 * Discord REST API and polls for replies, so it needs no open gateway
 * connection and no extra permissions beyond reading and sending in that channel.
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

export function setDiscordSetup(ctx: Context, setup: DiscordSetup) {
  if (!SNOWFLAKE.test(setup.channelId)) throw new PdError("invalid_discord", "The channel id is a long number.");
  if (!setup.allowedUserIds.length || !setup.allowedUserIds.every((u) => SNOWFLAKE.test(u))) {
    throw new PdError("invalid_discord", "List at least one Discord user id (a long number) who may answer.");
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
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetchImpl(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Bot ${token}`,
        "Content-Type": "application/json",
        "User-Agent": "DiscordBot (https://github.com/JaidenDeChon/broker-break, 0.1)",
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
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

/** Reads an answer from a reply, given the answers this task takes. */
export function parseReply(text: string, allowed: readonly string[]): string | null {
  const t = text
    .toLowerCase()
    .replace(/[’]/g, "'")
    .replace(/[^a-z_' ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const answer = SYNONYMS[t];
  return answer && allowed.includes(answer) ? answer : null;
}

const HUMAN_ANSWERS: Record<string, string> = {
  match: "match",
  not_match: "not match",
  still_listed: "still listed",
};

function compose(ctx: Context, t: typeof task.$inferSelect): string {
  const p = t.personId ? ctx.db.select().from(person).where(eq(person.id, t.personId)).get() : undefined;
  const who = p ? ctx.vault.open(p.displayNameSealed, "person.display_name") : "Household";
  const answers = TASK_DECISIONS[t.kind].map((d) => `**${HUMAN_ANSWERS[d] ?? d}**`).join(" or ");
  return [
    `**${who}**${t.brokerSlug ? ` · ${t.brokerSlug}` : ""}`,
    t.notes ?? "",
    `Reply to this message with ${answers}.`,
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * One pass: post every open task that has no message yet, then read new
 * replies and finish the tasks they answer. The context's actor should be
 * "discord", one of the actors allowed to finish tasks.
 */
export async function syncDiscord(ctx: Context, api: DiscordApi, now = new Date()) {
  const setup = getDiscordSetup(ctx);
  if (!setup) throw new PdError("discord_not_configured", "Run pd discord setup first.");
  const out = { posted: 0, answered: 0, ignored: 0 };

  // Read replies first, so a task answered here isn't posted again.
  let cursor = getSetting<string>(ctx.db, CURSOR_KEY);
  const first = cursor === undefined;
  const incoming = await api.messagesAfter(setup.channelId, cursor);
  for (const m of incoming) {
    cursor = m.id;
    if (first || m.author.bot) continue; // don't act on history from before the bot started
    const ref = m.message_reference?.message_id;
    const msg = ref
      ? ctx.db
          .select()
          .from(message)
          .where(and(eq(message.channel, "discord"), eq(message.externalId, ref)))
          .get()
      : undefined;
    if (!msg?.taskId) continue;
    const t = ctx.db.select().from(task).where(eq(task.id, msg.taskId)).get();
    if (!t || t.doneAt) continue;
    if (!setup.allowedUserIds.includes(m.author.id)) {
      out.ignored++;
      continue;
    }
    const answer = parseReply(m.content, TASK_DECISIONS[t.kind]);
    ctx.db
      .update(message)
      .set({ replyTextSealed: ctx.vault.seal(m.content, "message.reply"), repliedAt: now.toISOString() })
      .where(eq(message.id, msg.id))
      .run();
    if (!answer) {
      const answers = TASK_DECISIONS[t.kind].map((d) => HUMAN_ANSWERS[d] ?? d).join(" or ");
      await api.send(setup.channelId, `I didn't catch that. Reply with ${answers}.`, m.id);
      continue;
    }
    try {
      completeTask(ctx, t.id, { decision: answer }, now);
      await api.react(setup.channelId, m.id, "✅");
      out.answered++;
    } catch (e) {
      await api.send(setup.channelId, `That didn't work: ${(e as Error).message}`, m.id);
    }
  }
  if (cursor) setSetting(ctx.db, CURSOR_KEY, cursor);

  const posted = new Set(
    ctx.db
      .select({ t: message.taskId })
      .from(message)
      .where(eq(message.channel, "discord"))
      .all()
      .map((r) => r.t),
  );
  for (const t of ctx.db.select().from(task).where(isNull(task.doneAt)).orderBy(task.createdAt).all()) {
    if (posted.has(t.id)) continue;
    const body = compose(ctx, t);
    const sent = await api.send(setup.channelId, body);
    ctx.db
      .insert(message)
      .values({
        id: newId("msg"),
        taskId: t.id,
        channel: "discord",
        externalId: sent.id,
        sentAt: now.toISOString(),
        bodySealed: ctx.vault.seal(body, "message.body"),
      })
      .run();
    out.posted++;
  }
  if (out.posted || out.answered) audit(ctx.db, ctx.actor, "discord.sync", "message", null, out);
  return out;
}
