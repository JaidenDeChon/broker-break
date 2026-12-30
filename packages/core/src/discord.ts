import { and, eq, isNull } from "drizzle-orm";
import { audit, requirePerson } from "./audit";
import { captchaPicture } from "./captcha";
import type { Context } from "./context";
import { readCredential } from "./credentials";
import { message, settings, task } from "./db/schema";
import { PdError } from "./errors";
import { answerTask, compose, recordMessage, supersede, unpostedTasks } from "./messaging";
import { getSetting, setSetting } from "./settings";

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
  send(channelId: string, content: string, replyTo?: string, file?: DiscordFile): Promise<{ id: string }>;
  /** Messages after a message id, oldest first. */
  messagesAfter(channelId: string, after?: string): Promise<DiscordMessage[]>;
  react(channelId: string, messageId: string, emoji: string): Promise<void>;
}

/** A picture sent with a message, such as the CAPTCHA the agent couldn't pass. */
export interface DiscordFile {
  name: string;
  type: string;
  bytes: Uint8Array;
}

const SNOWFLAKE = /^\d{5,25}$/;

/** A Discord id for this moment, so the first pass reads only what comes after it. */
export function snowflakeAt(when: Date): string {
  return ((BigInt(when.getTime()) - 1420070400000n) << 22n).toString();
}

export function setDiscordSetup(ctx: Context, setup: DiscordSetup) {
  // It decides where steps are sent and whose replies answer them.
  requirePerson(ctx.actor, "change where messages go");
  if (!SNOWFLAKE.test(setup.channelId)) {
    throw new PdError("invalid_discord", "The channel id is a long number.", { field: "channelId" });
  }
  if (!setup.allowedUserIds.length || !setup.allowedUserIds.every((u) => SNOWFLAKE.test(u))) {
    throw new PdError("invalid_discord", "List at least one Discord user id (a long number) who may answer.", {
      field: "allowedUserIds",
    });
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

/** The bot token: DISCORD_BOT_TOKEN or secrets/discord_token, else the one pasted into the dashboard. */
export function readDiscordToken(ctx?: Context): string {
  const token = readCredential(ctx, "discord_token");
  if (!token) {
    throw new PdError(
      "discord_not_configured",
      "No Discord bot token. Paste it under Settings > Discord, or save it to secrets/discord_token.",
    );
  }
  return token;
}

export function restApi(token: string, fetchImpl: typeof fetch = fetch): DiscordApi {
  const call = async (
    method: string,
    path: string,
    body?: unknown,
    retried = false,
    file?: DiscordFile,
  ): Promise<unknown> => {
    // With a file, the message goes as multipart: its JSON in payload_json, the file as files[0].
    let form: FormData | undefined;
    if (file) {
      form = new FormData();
      form.append(
        "payload_json",
        JSON.stringify({ ...(body as object), attachments: [{ id: 0, filename: file.name }] }),
      );
      form.append("files[0]", new Blob([new Uint8Array(file.bytes)], { type: file.type }), file.name);
    }
    const res = await fetchImpl(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Bot ${token}`,
        ...(form ? {} : { "Content-Type": "application/json" }),
        "User-Agent": "DiscordBot (https://github.com/JaidenDeChon/broker-break, 0.1)",
      },
      ...(form ? { body: form } : body ? { body: JSON.stringify(body) } : {}),
    });
    if (res.status === 429 && !retried) {
      // Rate limited: wait as long as Discord asks (capped), then try once more.
      const wait = Number(((await res.json().catch(() => ({}))) as { retry_after?: number }).retry_after ?? 1);
      await Bun.sleep(Math.min(Math.max(wait, 0.1), 30) * 1000);
      return call(method, path, body, true, file);
    }
    if (!res.ok)
      throw new PdError("discord_error", `Discord answered ${res.status} for ${method} ${path.split("?")[0]}.`, {
        status: res.status,
      });
    return res.status === 204 ? null : res.json();
  };
  return {
    send: async (channelId, content, replyTo, file) =>
      (await call(
        "POST",
        `/channels/${channelId}/messages`,
        {
          content,
          allowed_mentions: { parse: [] },
          ...(replyTo ? { message_reference: { message_id: replyTo, fail_if_not_exists: false } } : {}),
        },
        false,
        file,
      )) as { id: string },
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

/** Sends a message about a task and records it, so a reply to it is matched to the task. */
async function post(
  ctx: Context,
  api: DiscordApi,
  channelId: string,
  taskId: string,
  body: string,
  now: Date,
  replyTo?: string,
  file?: DiscordFile,
) {
  const sent = await api.send(channelId, body, replyTo, file);
  recordMessage(ctx, "discord", taskId, sent.id, body, now);
}

/** The CAPTCHA picture to send with a task's message, if it has one and it can be read. */
function pictureOf(ctx: Context, t: typeof task.$inferSelect): DiscordFile | undefined {
  if (!t.captcha?.picture) return undefined;
  try {
    return captchaPicture(ctx, t);
  } catch {
    return undefined; // The words alone still say what happened.
  }
}

/** Posts a hello to the channel, to show the token, channel and permissions work. */
export async function testDiscord(ctx: Context, api: DiscordApi = restApi(readDiscordToken(ctx))) {
  const setup = getDiscordSetup(ctx);
  if (!setup) throw new PdError("discord_not_configured", "Save the channel and who may answer first.");
  await api.send(
    setup.channelId,
    "Broker Break is connected. Steps that need a person will show up here; reply to one to answer it.",
  );
  return { ok: true };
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

  for (const t of unpostedTasks(ctx, "discord")) {
    try {
      await post(
        ctx,
        api,
        setup.channelId,
        t.id,
        compose(ctx, t, { markdown: true }),
        now,
        undefined,
        pictureOf(ctx, t),
      );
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
  const problem = answerTask(ctx, msg.id, t, m.content, now);
  if (problem) {
    await post(ctx, api, setup.channelId, t.id, problem, now, m.id);
    return;
  }
  out.answered++;
  // The task is done either way; a missing Add Reactions permission shouldn't say otherwise.
  await api.react(setup.channelId, m.id, "✅").catch(() => {});
}
