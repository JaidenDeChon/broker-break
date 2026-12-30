import { and, desc, eq, isNotNull } from "drizzle-orm";
import { audit, requirePerson } from "./audit";
import { autopilotOff } from "./autopilot";
import type { Context } from "./context";
import { credentialSource } from "./credentials";
import { type MESSAGE_CHANNELS, message } from "./db/schema";
import { type DiscordApi, getDiscordSetup, readDiscordToken, restApi } from "./discord";
import { type MailSender, smtpSender } from "./email-optouts";
import { newMessageId, recordMailSend } from "./email-threads";
import { forField, PdError } from "./errors";
import { newId } from "./ids";
import { HOUR } from "./job-common";
import { mailFailure } from "./mail-failures";
import { monthOnItsWay } from "./messaging";
import { type Month, monthlyMessage, monthlyResults, shiftMonth, wallClock } from "./monthly-results";
import { getMailbox, getOptOutEmail, listPeople, normalizeIdentifier } from "./people";
import { deleteSetting, getSetting, setSetting } from "./settings";
import { getSmsSetup, readTwilioCredentials, redactLater, type SmsApi, twilioApi } from "./sms";
import { checkTimeZone } from "./usage";

/**
 * The monthly results message: on the 1st, one message to the place the
 * household picked, saying what the month before came to. It goes out only
 * once someone picks a place, and it's never a step to do. The message table
 * keeps one row a month, sent or not, with the reason when it didn't go.
 */

export type MonthlyChannel = (typeof MESSAGE_CHANNELS)[number];

const CHOICE_KEY = "monthly.choice";
const EMAIL_SEAL = "monthly.email";
const BODY_SEAL = "message.body";

/** The hour of the 1st it goes out from, in the household's time zone, so a phone doesn't buzz at midnight. */
const SEND_FROM_HOUR = 9;
/** One that failed is tried again this often, until it goes or the next month's takes its place. */
export const MONTHLY_RETRY_HOURS = 3;

interface MonthlyChoice {
  channel: MonthlyChannel;
  /** Kept while another channel is picked, so switching back doesn't ask again. */
  emailSealed?: string;
  timeZone: string;
  /** The month it was turned on in: the first one it reports. */
  since: Month;
}

/** How each channel sends. Tests and previews pass stand-ins. */
export interface MonthlySenders {
  mail?: MailSender;
  discord?: DiscordApi;
  sms?: SmsApi;
}

const choiceOf = (ctx: Context) => getSetting<MonthlyChoice>(ctx.db, CHOICE_KEY);
const rowOf = (ctx: Context, month: Month) => ctx.db.select().from(message).where(eq(message.month, month)).get();
type MonthRow = NonNullable<ReturnType<typeof rowOf>>;
/** A channel gives every message it takes an id. */
const wentOut = (row: MonthRow | undefined) => Boolean(row?.externalId);

/* The choice -------------------------------------------------------------------- */

export interface MonthlyInput {
  /** Null: no monthly message. */
  channel: MonthlyChannel | null;
  /** For email: where it goes. Left out keeps the saved address. */
  email?: string;
  /** The time zone the dashboard is open in: it decides when the 1st is. */
  timeZone: string;
}

/** Picks where the monthly message goes, or turns it off. Asked once, by a person only. */
export function setMonthlyChoice(ctx: Context, input: MonthlyInput, now = new Date()) {
  requirePerson(ctx.actor, "change where the monthly message goes");
  const { channel } = input;
  const timeZone = checkTimeZone(input.timeZone);
  if (!channel) {
    deleteSetting(ctx.db, CHOICE_KEY);
  } else {
    const before = choiceOf(ctx);
    const email = input.email?.trim();
    const emailSealed = email
      ? ctx.vault.seal(
          forField("email", () => normalizeIdentifier("email", email)),
          EMAIL_SEAL,
        )
      : before?.emailSealed;
    if (channel === "email" && !emailSealed) {
      throw new PdError("invalid_monthly", "Give the email address it should go to.", { field: "email" });
    }
    const missing = notReady(ctx, channel);
    if (missing) throw new PdError("invalid_monthly", missing, { field: "channel" });
    const since = before?.since ?? wallClock(timeZone)(now).month;
    setSetting(ctx.db, CHOICE_KEY, { channel, emailSealed, timeZone, since } satisfies MonthlyChoice);
  }
  audit(ctx.db, ctx.actor, "monthly.choice", "settings", CHOICE_KEY, { channel });
  return monthlyStatus(ctx, now);
}

/** The address it's emailed to, for the dashboard's form. Reading it is logged. */
export function monthlyEmail(ctx: Context): { email: string | null } {
  audit(ctx.db, ctx.actor, "monthly.email.reveal", "settings", CHOICE_KEY);
  const sealed = choiceOf(ctx)?.emailSealed;
  return { email: sealed ? ctx.vault.open(sealed, EMAIL_SEAL) : null };
}

/** People whose opt-out inbox can send, so the message can go from it. */
const senders = (ctx: Context) =>
  listPeople(ctx).flatMap((p) => {
    const box = getMailbox(ctx, p.id);
    const from = getOptOutEmail(ctx, p.id);
    return box?.send && from ? [{ personId: p.id, box, from }] : [];
  });

/** Why a channel can't send yet, with where to set it up, or null when it can. */
function notReady(ctx: Context, channel: MonthlyChannel): string | null {
  const ready = {
    email: () => senders(ctx).length > 0,
    discord: () => Boolean(getDiscordSetup(ctx)) && credentialSource(ctx, "discord_token") !== null,
    sms: () => Boolean(getSmsSetup(ctx)) && credentialSource(ctx, "twilio") !== null,
  };
  return ready[channel]() ? null : NOT_READY[channel];
}

const NOT_READY: Record<MonthlyChannel, string> = {
  email: "No opt-out inbox can send email. Connect one, with sending on, on a person's page under Opt-out inbox.",
  discord: "Discord isn't set up. Add it under Settings > Discord.",
  sms: "Text messages aren't set up. Add them under Settings > Text messages.",
};

/* When ---------------------------------------------------------------------------- */

/** The next month to report: the one before this, until its message went out, then this one. */
function nextMonth(ctx: Context, choice: MonthlyChoice, now: Date): Month {
  const current = wallClock(choice.timeZone)(now).month;
  const last = shiftMonth(current, -1);
  return last >= choice.since && !wentOut(rowOf(ctx, last)) ? last : current;
}

/** The month whose message should go out now, or null. A month missed while the computer was off is skipped. */
function dueMonth(ctx: Context, choice: MonthlyChoice, now: Date): Month | null {
  const { month: current, day, hour } = wallClock(choice.timeZone)(now);
  const month = nextMonth(ctx, choice, now);
  if (month === current || (day === 1 && hour < SEND_FROM_HOUR)) return null;
  const tried = rowOf(ctx, month);
  return tried && now.getTime() - Date.parse(tried.sentAt) < MONTHLY_RETRY_HOURS * HOUR ? null : month;
}

/** What keeps the message from going out though it's turned on: nothing is running to report. */
function pausedBy(ctx: Context): "switched_off" | "nobody" | null {
  if (autopilotOff(ctx)) return "switched_off";
  return listPeople(ctx).some((p) => p.active) ? null : "nobody";
}

/* Sending ------------------------------------------------------------------------- */

/** What a channel made of a message: the id it gave it, and what went wrong, if anything did. */
interface Delivery {
  id: string | null;
  problem: string | null;
}

/** Plain words for the answers a person can do something about. Anything else is the service's own trouble. */
const REFUSED: Record<"discord" | "sms", { name: string; says: Record<number, string> }> = {
  discord: {
    name: "Discord",
    says: {
      401: "Discord didn't accept the bot's token. Paste a new one under Settings > Discord.",
      403: "The bot isn't allowed to post in that Discord channel. Give it View Channel and Send Messages there.",
      404: "That Discord channel is gone, or the bot isn't in its server. Check the channel under Settings > Discord.",
    },
  },
  sms: {
    name: "Twilio",
    says: {
      400: "Twilio didn't accept one of the phone numbers. Check them under Settings > Text messages.",
      401: "Twilio didn't accept the account SID or token. Paste them again under Settings > Text messages.",
    },
  },
};

function refusal(service: keyof typeof REFUSED, e: unknown): string {
  const { name, says } = REFUSED[service];
  const status = e instanceof PdError ? e.details?.status : undefined;
  if (typeof status !== "number") return `${name} couldn't be reached.`;
  return says[status] ?? `${name} answered with an error (${status}).`;
}

type Words = ReturnType<typeof monthlyMessage>;

/** From the first opt-out inbox that takes it. */
async function sendByEmail(
  ctx: Context,
  sealed: string | undefined,
  words: Words,
  now: Date,
  send: MailSender,
): Promise<Delivery> {
  if (!sealed)
    return { id: null, problem: "There's no email address to send it to. Add one under Settings > Running by itself." };
  const to = ctx.vault.open(sealed, EMAIL_SEAL);
  let problem: string | null = null;
  for (const { personId, box, from } of senders(ctx)) {
    const messageId = newMessageId(from);
    try {
      await send(box, { from, to, replyTo: from, ...words, messageId });
      recordMailSend(ctx, personId, now, null);
      return { id: messageId, problem: null };
    } catch (e) {
      const failure = mailFailure(e);
      recordMailSend(ctx, personId, now, failure.badAddress ? null : failure);
      problem = failure.message;
    }
  }
  return { id: null, problem };
}

async function sendByDiscord(ctx: Context, words: Words, given?: DiscordApi): Promise<Delivery> {
  const setup = getDiscordSetup(ctx);
  if (!setup) return { id: null, problem: NOT_READY.discord };
  try {
    const api = given ?? restApi(readDiscordToken(ctx));
    return { id: (await api.send(setup.channelId, words.text)).id, problem: null };
  } catch (e) {
    return { id: null, problem: refusal("discord", e) };
  }
}

/** To every number. When only some got it, it counts as sent, since trying again would text those twice. */
async function sendBySms(ctx: Context, words: Words, now: Date, given?: SmsApi): Promise<Delivery> {
  const setup = getSmsSetup(ctx);
  if (!setup) return { id: null, problem: NOT_READY.sms };
  const { from, to } = setup;
  let api = given;
  const sids: string[] = [];
  let problem: string | null = null;
  for (const number of to) {
    try {
      api ??= twilioApi(readTwilioCredentials(ctx));
      const { sid } = await api.send(from, number, words.text);
      sids.push(sid);
      redactLater(ctx, sid, now);
    } catch (e) {
      problem = refusal("sms", e);
    }
  }
  if (problem && sids.length) problem = `It reached ${sids.length} of ${to.length} numbers. ${problem}`;
  return { id: sids[0] ?? null, problem };
}

async function deliver(
  ctx: Context,
  choice: MonthlyChoice,
  words: Words,
  now: Date,
  via: MonthlySenders,
): Promise<Delivery> {
  const missing = notReady(ctx, choice.channel);
  if (missing) return { id: null, problem: missing };
  switch (choice.channel) {
    case "email":
      return sendByEmail(ctx, choice.emailSealed, words, now, via.mail ?? smtpSender);
    case "discord":
      return sendByDiscord(ctx, words, via.discord);
    case "sms":
      return sendBySms(ctx, words, now, via.sms);
  }
}

/** Kept on the row while it's going out, so it's what shows if Broker Break stops halfway. */
const INTERRUPTED = "Broker Break stopped while this was going out, so it may not have arrived.";

async function sendMonth(ctx: Context, choice: MonthlyChoice, month: Month, now: Date, via: MonthlySenders) {
  // The hourly check and a person pressing Try now mustn't both send it.
  if (monthOnItsWay.month) return null;
  monthOnItsWay.month = month;
  try {
    const words = monthlyMessage(monthlyResults(ctx, month, choice.timeZone), choice.channel);
    const row = {
      channel: choice.channel,
      sentAt: now.toISOString(),
      bodySealed: ctx.vault.seal(words.text, BODY_SEAL),
      problem: INTERRUPTED,
    };
    // On record before it goes, so a result that can't be saved doesn't send it again every hour.
    ctx.db
      .insert(message)
      .values({ id: newId("msg"), month, ...row })
      .onConflictDoUpdate({ target: message.month, set: row })
      .run();
    const { id, problem } = await deliver(ctx, choice, words, now, via);
    ctx.db.update(message).set({ externalId: id, problem }).where(eq(message.month, month)).run();
    audit(ctx.db, ctx.actor, "monthly.send", "message", null, { month, channel: choice.channel, sent: Boolean(id) });
    return { month, sent: Boolean(id), problem };
  } finally {
    monthOnItsWay.month = null;
  }
}

/** Sends last month's message when it's due. Part of the hourly check; null when there's nothing to send. */
export async function sendMonthlyMessage(ctx: Context, now = new Date(), via: MonthlySenders = {}) {
  const choice = choiceOf(ctx);
  if (!choice || pausedBy(ctx)) return null;
  const month = dueMonth(ctx, choice, now);
  return month ? sendMonth(ctx, choice, month, now, via) : null;
}

/** Tries a message that failed again now, instead of at the next retry. */
export async function retryMonthlyMessage(ctx: Context, now = new Date(), via: MonthlySenders = {}) {
  requirePerson(ctx.actor, "send the monthly message");
  const choice = choiceOf(ctx);
  const failed = choice && failedMonth(ctx, choice, now);
  if (failed && !pausedBy(ctx)) await sendMonth(ctx, choice, failed.month, now, via);
  return monthlyStatus(ctx, now);
}

const TEST: Words = {
  subject: "A test from Broker Break",
  text: "This is a test from Broker Break. Your monthly results will come here.",
};

/** Sends a line to the saved place, to show that it arrives. */
export async function testMonthlyMessage(ctx: Context, now = new Date(), via: MonthlySenders = {}) {
  requirePerson(ctx.actor, "send a test message");
  const choice = choiceOf(ctx);
  if (!choice) throw new PdError("monthly_off", "Pick where the monthly message goes first.");
  const { problem } = await deliver(ctx, choice, TEST, now, via);
  audit(ctx.db, ctx.actor, "monthly.test", "settings", CHOICE_KEY, { channel: choice.channel, ok: !problem });
  if (problem) throw new PdError("monthly_not_sent", problem);
  return { ok: true };
}

/* For the dashboard ---------------------------------------------------------------- */

/** The month whose message was tried and hasn't gone, and why, or undefined. */
function failedMonth(ctx: Context, choice: MonthlyChoice, now: Date) {
  const month = nextMonth(ctx, choice, now);
  const row = rowOf(ctx, month);
  return row && !wentOut(row) && monthOnItsWay.month !== month ? { month, problem: row.problem } : undefined;
}

/** The newest month whose message went out, and what still went wrong with it, like one of two numbers. */
function lastSent(ctx: Context) {
  const row = ctx.db
    .select()
    .from(message)
    .where(and(isNotNull(message.month), isNotNull(message.externalId)))
    .orderBy(desc(message.month))
    .limit(1)
    .get();
  return row?.month ? { month: row.month, problem: row.problem } : null;
}

/** Where the monthly message goes, when the next one does, what it would say today, and what's in its way. */
export function monthlyStatus(ctx: Context, now = new Date()) {
  const choice = choiceOf(ctx);
  const failed = choice && failedMonth(ctx, choice, now);
  const covers = choice && nextMonth(ctx, choice, now);
  return {
    channel: choice?.channel ?? null,
    hasEmail: Boolean(choice?.emailSealed),
    /** Why each channel can't be picked yet. */
    notReady: { email: notReady(ctx, "email"), discord: notReady(ctx, "discord"), sms: notReady(ctx, "sms") },
    paused: choice ? pausedBy(ctx) : null,
    /** The month the next message covers, the 1st it goes out on, and whether that has come: then the next check sends it. */
    next: covers
      ? { month: covers, on: `${shiftMonth(covers, 1)}-01`, due: dueMonth(ctx, choice, now) !== null }
      : null,
    /** The month going out right now. */
    sending: monthOnItsWay.month,
    lastSent: lastSent(ctx),
    /** A message that didn't go, or what would stop the next one. */
    problem: choice ? (failed?.problem ?? notReady(ctx, choice.channel)) : null,
    failedMonth: failed?.month ?? null,
  };
}

/** What this month's message would say if the month ended now. */
export function monthlyPreview(ctx: Context, channel: MonthlyChannel, timeZone: string, now = new Date()) {
  const zone = checkTimeZone(timeZone);
  return monthlyMessage(monthlyResults(ctx, wallClock(zone)(now).month, zone), channel);
}
