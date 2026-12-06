import { and, desc, eq, isNull } from "drizzle-orm";
import { audit } from "./audit";
import type { Context } from "./context";
import { message, task } from "./db/schema";
import { PdError } from "./errors";
import { answerTask, compose, recordMessage, unpostedTasks } from "./messaging";
import { readSecret } from "./secrets";
import { getSetting, setSetting } from "./settings";

/**
 * Human steps by text message, through Twilio (paid; optional). Each open
 * task is texted to the household's numbers with a short number, and a
 * reply like "12 done" finishes it ("done" alone works when only one task
 * is waiting). Only replies from those numbers count. Replies are read by
 * polling Twilio's API, so nothing has to reach this computer from outside.
 * Message bodies are removed from Twilio's logs once handled.
 */

const API = "https://api.twilio.com/2010-04-01";
const SETUP_KEY = "sms.setup";
const STATE_KEY = "sms.state";
const E164 = /^\+[1-9]\d{6,14}$/;
/** Twilio's limit for one message's body. */
const MAX_BODY = 1600;
/** Long enough for Twilio to have delivered a text before its body is removed. */
const REDACT_AFTER_MS = 15 * 60_000;
const SEEN_KEPT = 500;

export interface SmsSetup {
  /** The Twilio number texts come from, in E.164 (+16025550100). */
  from: string;
  /** The household's numbers: texts go to each, and only their replies count. */
  to: string[];
}

interface SmsState {
  /** Replies before this time are never acted on. */
  since: string;
  /** Inbound message ids already handled. */
  seen: string[];
  /** Short number in a text → its task. */
  codes: Record<string, string>;
  nextCode: number;
  /** Texts whose bodies are still in Twilio's logs. */
  toRedact: { sid: string; at: string }[];
}

export interface SmsMessage {
  sid: string;
  from: string;
  to: string;
  body: string;
  direction: string;
  date_sent: string | null;
}

/** The few Twilio calls this needs. Tests pass a fake. */
export interface SmsApi {
  send(from: string, to: string, body: string): Promise<{ sid: string }>;
  /** Texts to a number since a day, newest first. */
  received(to: string, since: Date): Promise<SmsMessage[]>;
  /** Removes a text's body from Twilio's logs. */
  redact(sid: string): Promise<void>;
}

export function setSmsSetup(ctx: Context, setup: SmsSetup) {
  if (!E164.test(setup.from)) throw new PdError("invalid_sms", "The Twilio number looks like +16025550100.");
  if (!setup.to.length || !setup.to.every((n) => E164.test(n))) {
    throw new PdError("invalid_sms", "List at least one number to text, like +16025550100.");
  }
  setSetting(ctx.db, SETUP_KEY, { from: setup.from, to: [...new Set(setup.to)] });
  audit(ctx.db, ctx.actor, "sms.setup", "settings", SETUP_KEY, { numbers: setup.to.length });
  return { from: setup.from, numbers: setup.to.length };
}

export const getSmsSetup = (ctx: Context) => getSetting<SmsSetup>(ctx.db, SETUP_KEY);

/** "ACCOUNT_SID:AUTH_TOKEN" from secrets/twilio, or TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN. */
export function readTwilioCredentials(): { sid: string; token: string } {
  if (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN) {
    return { sid: process.env.TWILIO_ACCOUNT_SID, token: process.env.TWILIO_AUTH_TOKEN };
  }
  const text = readSecret("twilio", { fileVar: "PD_TWILIO_FILE" });
  const [sid, token] = (text ?? "").split(":").map((s) => s.trim());
  if (!sid || !token) {
    throw new PdError("sms_not_configured", 'No Twilio credentials. Save "ACCOUNT_SID:AUTH_TOKEN" to secrets/twilio.');
  }
  if (!/^AC[0-9a-f]{32}$/.test(sid)) throw new PdError("sms_not_configured", "The Twilio account SID starts with AC.");
  return { sid, token };
}

const ymd = (d: Date) => d.toISOString().slice(0, 10);

export function twilioApi(creds: { sid: string; token: string }, fetchImpl: typeof fetch = fetch): SmsApi {
  const base = `${API}/Accounts/${creds.sid}`;
  const auth = `Basic ${btoa(`${creds.sid}:${creds.token}`)}`;
  const call = async (method: string, path: string, form?: Record<string, string>) => {
    const res = await fetchImpl(`${base}${path}`, {
      method,
      headers: { Authorization: auth, ...(form ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) },
      ...(form ? { body: new URLSearchParams(form).toString() } : {}),
    });
    if (!res.ok) throw new PdError("sms_error", `Twilio answered ${res.status} for ${method} ${path.split("?")[0]}.`);
    return res.json() as Promise<Record<string, unknown>>;
  };
  return {
    send: async (from, to, body) => ({
      sid: String((await call("POST", "/Messages.json", { From: from, To: to, Body: body })).sid),
    }),
    received: async (to, since) => {
      const q = new URLSearchParams({ To: to, "DateSent>": ymd(since), PageSize: "100" });
      return ((await call("GET", `/Messages.json?${q}`)).messages ?? []) as SmsMessage[];
    },
    redact: async (sid) => {
      await call("POST", `/Messages/${sid}.json`, { Body: "" });
    },
  };
}

function loadState(ctx: Context, now: Date): SmsState {
  return (
    getSetting<SmsState>(ctx.db, STATE_KEY) ?? {
      since: now.toISOString(),
      seen: [],
      codes: {},
      nextCode: 1,
      toRedact: [],
    }
  );
}

/** Words carriers and Twilio treat as opt-out or help requests; they're Twilio's to answer. */
const CARRIER_WORDS = new Set([
  "stop",
  "stopall",
  "unsubscribe",
  "cancel",
  "end",
  "quit",
  "start",
  "unstop",
  "help",
  "info",
]);

/**
 * One pass: read new replies and finish the tasks they answer, text every
 * open task that has no text yet, then remove handled bodies from Twilio's
 * logs. The context's actor should be "sms". A failure skips that message.
 */
export async function syncSms(ctx: Context, api: SmsApi, now = new Date()) {
  const setup = getSmsSetup(ctx);
  if (!setup) throw new PdError("sms_not_configured", "Run pd sms setup first.");
  const state = loadState(ctx, now);
  const out = { sent: 0, answered: 0, ignored: 0, failed: 0 };
  const reply = async (to: string, body: string) => {
    const sent = await api.send(setup.from, to, body.slice(0, MAX_BODY));
    state.toRedact.push({ sid: sent.sid, at: now.toISOString() });
  };

  // Saved even when a call fails part way, so codes already texted stay known.
  try {
    // Finished tasks free their numbers.
    for (const [code, taskId] of Object.entries(state.codes)) {
      const t = ctx.db.select({ doneAt: task.doneAt }).from(task).where(eq(task.id, taskId)).get();
      if (!t || t.doneAt) delete state.codes[code];
    }

    // Twilio filters by day; seen ids keep a reply from being handled twice.
    const since = new Date(Math.max(Date.parse(state.since), now.getTime() - 2 * 86_400_000) - 86_400_000);
    const inbound = (await api.received(setup.from, since))
      .filter((m) => m.direction === "inbound" && !state.seen.includes(m.sid))
      .filter((m) => m.date_sent && Date.parse(m.date_sent) >= Date.parse(state.since))
      .reverse();
    for (const m of inbound) {
      state.seen.push(m.sid);
      if (!setup.to.includes(m.from)) {
        out.ignored++;
        continue;
      }
      state.toRedact.push({ sid: m.sid, at: "" });
      try {
        const problem = await handleReply(ctx, state, m, now);
        if (problem === null) out.answered++;
        else if (problem) await reply(m.from, problem);
      } catch {
        out.failed++;
      }
    }

    for (const t of unpostedTasks(ctx, "sms")) {
      const code = codeFor(state, t.id);
      const body = `Broker Break #${code}\n${compose(ctx, t, { code })}`.slice(0, MAX_BODY);
      try {
        for (const to of setup.to) {
          const sent = await api.send(setup.from, to, body);
          state.toRedact.push({ sid: sent.sid, at: now.toISOString() });
          recordMessage(ctx, "sms", t.id, sent.sid, body, now);
        }
        out.sent++;
      } catch {
        out.failed++;
        break;
      }
    }

    // Bodies leave Twilio's logs once handled (replies) or delivered (texts); a failure is retried for a few days.
    const keep: SmsState["toRedact"] = [];
    for (const r of state.toRedact) {
      const age = r.at ? now.getTime() - Date.parse(r.at) : Number.POSITIVE_INFINITY;
      if (r.at && age < REDACT_AFTER_MS) {
        keep.push(r);
        continue;
      }
      try {
        await api.redact(r.sid);
      } catch {
        const first = r.at || now.toISOString();
        if (now.getTime() - Date.parse(first) < 3 * 86_400_000) keep.push({ sid: r.sid, at: first });
      }
    }
    state.toRedact = keep;
  } finally {
    state.seen = state.seen.slice(-SEEN_KEPT);
    setSetting(ctx.db, STATE_KEY, state);
  }
  if (out.sent || out.answered) audit(ctx.db, ctx.actor, "sms.sync", "message", null, out);
  return out;
}

/** A free short number for a task's texts, reusing the one it has. */
function codeFor(state: SmsState, taskId: string): number {
  const had = Object.entries(state.codes).find(([, id]) => id === taskId);
  if (had) return Number(had[0]);
  let code = state.nextCode;
  while (state.codes[code]) code = (code % 999) + 1;
  state.codes[code] = taskId;
  state.nextCode = (code % 999) + 1;
  return code;
}

/**
 * Finishes the task a reply names. Returns null when it did, a message for
 * the person when it couldn't, or "" when there's nothing to say.
 */
async function handleReply(ctx: Context, state: SmsState, m: SmsMessage, now: Date): Promise<string | null> {
  const text = m.body.trim();
  if (CARRIER_WORDS.has(text.toLowerCase())) return "";
  const numbered = text.match(/^#?(\d{1,3})\b[\s,.:-]*(.*)$/s);
  const open = Object.entries(state.codes);
  const code = numbered ? numbered[1]! : open.length === 1 ? open[0]![0] : null;
  const answer = numbered ? numbered[2]! : text;
  if (!code) {
    return open.length
      ? `Which one? Start with its number, like "${open[0]![0]} done".`
      : "Nothing is waiting for an answer right now.";
  }
  const taskId = state.codes[code];
  const t = taskId ? ctx.db.select().from(task).where(eq(task.id, taskId)).get() : undefined;
  if (!t || t.doneAt) return `#${code} isn't waiting for an answer.`;
  const msg = ctx.db
    .select({ id: message.id })
    .from(message)
    .where(and(eq(message.channel, "sms"), eq(message.taskId, t.id), isNull(message.supersededAt)))
    .orderBy(desc(message.sentAt))
    .get();
  if (!msg) return `#${code} isn't waiting for an answer.`;
  const problem = answerTask(ctx, msg.id, t, answer, now, text);
  if (problem) return `#${code}: ${problem}`;
  delete state.codes[code];
  return null;
}
