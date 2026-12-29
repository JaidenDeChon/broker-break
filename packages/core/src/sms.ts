import { and, desc, eq, isNull } from "drizzle-orm";
import { audit, requirePerson } from "./audit";
import type { Context } from "./context";
import { readCredential } from "./credentials";
import { message, task } from "./db/schema";
import { PdError } from "./errors";
import { answerTask, compose, recordMessage, unpostedTasks } from "./messaging";
import { deleteSetting, getSetting, setSetting } from "./settings";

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
/** Texts sent outside a pass, whose bodies the next pass takes on to remove. */
const SENT_ELSEWHERE_KEY = "sms.sent_elsewhere";
const E164 = /^\+[1-9]\d{6,14}$/;
/** Twilio's limit for one message's body. */
const MAX_BODY = 1600;
/** Long enough for Twilio to have delivered a text before its body is removed. */
const REDACT_AFTER_MS = 15 * 60_000;
const SEEN_KEPT = 2000;
const MAX_PAGES = 5;

export interface SmsSetup {
  /** The Twilio number texts come from, in E.164 (+16025550100). */
  from: string;
  /** The household's numbers: texts go to each, and only their replies count. */
  to: string[];
}

interface SmsState {
  /** Replies before this time are never acted on. */
  since: string;
  /** The last pass that read replies; the next one looks back from here. */
  lastRead?: string;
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
  /** Texts from one number to another since a day (GMT), newest first. */
  received(to: string, from: string, since: Date): Promise<SmsMessage[]>;
  /** Removes a text's body from Twilio's logs. */
  redact(sid: string): Promise<void>;
}

export function setSmsSetup(ctx: Context, setup: SmsSetup) {
  // It decides where steps are sent and whose replies answer them.
  requirePerson(ctx.actor, "change where messages go");
  if (!E164.test(setup.from)) {
    throw new PdError("invalid_sms", "The Twilio number looks like +16025550100.", { field: "from" });
  }
  if (!setup.to.length || !setup.to.every((n) => E164.test(n))) {
    throw new PdError("invalid_sms", "List at least one number to text, like +16025550100.", { field: "to" });
  }
  setSetting(ctx.db, SETUP_KEY, { from: setup.from, to: [...new Set(setup.to)] });
  audit(ctx.db, ctx.actor, "sms.setup", "settings", SETUP_KEY, { numbers: setup.to.length });
  return { from: setup.from, numbers: setup.to.length };
}

export const getSmsSetup = (ctx: Context) => getSetting<SmsSetup>(ctx.db, SETUP_KEY);

/** The numbers texts go to, for the dashboard's form. Reading them is logged. */
export function smsNumbers(ctx: Context): string[] {
  audit(ctx.db, ctx.actor, "sms.numbers.reveal", "settings", SETUP_KEY);
  return getSmsSetup(ctx)?.to ?? [];
}

/**
 * "ACCOUNT_SID:AUTH_TOKEN" from TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN or
 * secrets/twilio, else what was pasted into the dashboard.
 */
export function readTwilioCredentials(ctx?: Context): { sid: string; token: string } {
  const [sid, token] = readCredential(ctx, "twilio")
    .split(":")
    .map((s) => s.trim());
  if (!sid || !token) {
    throw new PdError(
      "sms_not_configured",
      'No Twilio credentials. Paste them under Settings > Text messages, or save "ACCOUNT_SID:AUTH_TOKEN" to secrets/twilio.',
    );
  }
  if (!/^AC[0-9a-f]{32}$/.test(sid)) throw new PdError("sms_not_configured", "The Twilio account SID starts with AC.");
  return { sid, token };
}

type SentText = SmsState["toRedact"][number];

/**
 * Has a text's body removed from Twilio's logs by the next pass. A pass keeps
 * its state in memory while it runs, so anything else that texts leaves its
 * ids here instead of in that state.
 */
export function redactLater(ctx: Context, sid: string, now: Date) {
  const waiting = getSetting<SentText[]>(ctx.db, SENT_ELSEWHERE_KEY) ?? [];
  setSetting(ctx.db, SENT_ELSEWHERE_KEY, [...waiting, { sid, at: now.toISOString() }]);
}

function takeSentElsewhere(ctx: Context): SentText[] {
  const waiting = getSetting<SentText[]>(ctx.db, SENT_ELSEWHERE_KEY) ?? [];
  if (waiting.length) deleteSetting(ctx.db, SENT_ELSEWHERE_KEY);
  return waiting;
}

const ymd = (d: Date) => d.toISOString().slice(0, 10);

export function twilioApi(creds: { sid: string; token: string }, fetchImpl: typeof fetch = fetch): SmsApi {
  const base = `${API}/Accounts/${creds.sid}`;
  const auth = `Basic ${btoa(`${creds.sid}:${creds.token}`)}`;
  const call = async (method: string, path: string, form?: Record<string, string>) => {
    // A next page comes as a path from the API's root.
    const url = path.startsWith("/2010-04-01/") ? `https://api.twilio.com${path}` : `${base}${path}`;
    const res = await fetchImpl(url, {
      method,
      headers: { Authorization: auth, ...(form ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) },
      ...(form ? { body: new URLSearchParams(form).toString() } : {}),
    });
    if (!res.ok) {
      throw new PdError("sms_error", `Twilio answered ${res.status} for ${method} ${path.split("?")[0]}.`, {
        status: res.status,
      });
    }
    return res.json() as Promise<Record<string, unknown>>;
  };
  return {
    send: async (from, to, body) => ({
      sid: String((await call("POST", "/Messages.json", { From: from, To: to, Body: body })).sid),
    }),
    received: async (to, from, since) => {
      const q = new URLSearchParams({ To: to, From: from, "DateSent>": ymd(since), PageSize: "200" });
      const out: SmsMessage[] = [];
      let path: string | null = `/Messages.json?${q}`;
      for (let page = 0; path && page < MAX_PAGES; page++) {
        const r = await call("GET", path);
        out.push(...((r.messages ?? []) as SmsMessage[]));
        path = typeof r.next_page_uri === "string" ? r.next_page_uri : null;
      }
      return out;
    },
    redact: async (sid) => {
      if (!/^[SM]M[0-9a-f]{32}$/.test(sid)) throw new PdError("sms_error", "Not a Twilio message id.");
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
 * Sending a redacted ID is answered on the dashboard or Discord only: a
 * text's sender number can be faked, and one word would send an ID.
 */
const NOT_BY_TEXT = new Set(["approve"]);

const textBody = (ctx: Context, t: typeof task.$inferSelect, code: number) =>
  `Broker Break #${code}\n${
    NOT_BY_TEXT.has(t.kind)
      ? compose(ctx, t).replace(/\nReply to this message with .*$/, "\nAnswer this one on the dashboard or in Discord.")
      : compose(ctx, t, { code })
  }`.slice(0, MAX_BODY);

/**
 * One pass: read new replies and finish the tasks they name, text every
 * open task that has no text yet, then remove handled bodies from Twilio's
 * logs. The context's actor should be "sms". A failure skips that message.
 * Run one pass at a time (the sms service, or pd sms sync, not both).
 */
export async function syncSms(ctx: Context, api: SmsApi, now = new Date()) {
  const setup = getSmsSetup(ctx);
  if (!setup) throw new PdError("sms_not_configured", "Run pd sms setup first.");
  const state = loadState(ctx, now);
  const save = () => {
    state.seen = state.seen.slice(-SEEN_KEPT);
    setSetting(ctx.db, STATE_KEY, state);
  };
  const out = { sent: 0, answered: 0, ignored: 0, failed: 0, unredacted: 0 };
  const reply = async (to: string, body: string) => {
    const sent = await api.send(setup.from, to, body.slice(0, MAX_BODY));
    state.toRedact.push({ sid: sent.sid, at: now.toISOString() });
  };

  // Finished tasks free their numbers (reused only once the counter wraps).
  for (const [code, taskId] of Object.entries(state.codes)) {
    const t = ctx.db.select({ doneAt: task.doneAt }).from(task).where(eq(task.id, taskId)).get();
    if (!t || t.doneAt) delete state.codes[code];
  }

  // Replies, from the listed numbers only, since a day before the last read (Twilio filters by day).
  const from = Date.parse(state.lastRead ?? state.since) - 86_400_000;
  const inbound: SmsMessage[] = [];
  for (const number of setup.to) {
    try {
      inbound.push(...(await api.received(setup.from, number, new Date(from))));
    } catch {
      out.failed++;
    }
  }
  const fresh = inbound
    .filter((m) => m.direction === "inbound" && setup.to.includes(m.from) && !state.seen.includes(m.sid))
    .filter((m) => m.date_sent && Date.parse(m.date_sent) >= Date.parse(state.since))
    .sort((a, b) => Date.parse(a.date_sent!) - Date.parse(b.date_sent!));
  if (!out.failed) state.lastRead = now.toISOString();
  for (const m of fresh) {
    state.seen.push(m.sid);
    state.toRedact.push({ sid: m.sid, at: "" });
    try {
      const problem = handleReply(ctx, state, m, now);
      if (problem === null) out.answered++;
      else if (problem) await reply(m.from, problem);
    } catch {
      out.failed++;
    }
    save();
  }

  for (const t of unpostedTasks(ctx, "sms")) {
    const code = codeFor(state, t.id);
    save(); // the number is known before any text carries it
    const body = textBody(ctx, t, code);
    const sids: string[] = [];
    try {
      for (const to of setup.to) {
        const sent = await api.send(setup.from, to, body);
        sids.push(sent.sid);
        state.toRedact.push({ sid: sent.sid, at: now.toISOString() });
        save();
      }
    } catch {
      // Not every number got it: it's texted again (with the same number) next pass.
      out.failed++;
      break;
    }
    recordMessage(ctx, "sms", t.id, sids[0]!, body, now);
    out.sent++;
  }

  state.toRedact.push(...takeSentElsewhere(ctx));
  save();
  // Bodies leave Twilio's logs once handled (replies) or delivered (texts); a failure is retried for a few days.
  const keep: SmsState["toRedact"] = [];
  for (const r of state.toRedact) {
    if (r.at && now.getTime() - Date.parse(r.at) < REDACT_AFTER_MS) {
      keep.push(r);
      continue;
    }
    try {
      await api.redact(r.sid);
    } catch {
      const first = r.at || now.toISOString();
      if (now.getTime() - Date.parse(first) < 3 * 86_400_000) keep.push({ sid: r.sid, at: first });
      else out.unredacted++;
    }
  }
  state.toRedact = keep;
  save();
  if (out.sent || out.answered || out.unredacted) audit(ctx.db, ctx.actor, "sms.sync", "message", null, out);
  return out;
}

/**
 * A short number for a task's texts: the one it has, else the next unused
 * one. Numbers aren't reused until the counter wraps at 999, so a late reply
 * to a finished task can't land on a newer one.
 */
function codeFor(state: SmsState, taskId: string): number {
  const had = Object.entries(state.codes).find(([, id]) => id === taskId);
  if (had) return Number(had[0]);
  if (Object.keys(state.codes).length >= 999) throw new PdError("sms_busy", "999 steps are already waiting by text.");
  let code = state.nextCode;
  while (state.codes[code]) code = (code % 999) + 1;
  state.codes[code] = taskId;
  state.nextCode = (code % 999) + 1;
  return code;
}

/**
 * Finishes the task a reply names by its number. Returns null when it did,
 * a message for the person when it couldn't, or "" when there's nothing to say.
 */
function handleReply(ctx: Context, state: SmsState, m: SmsMessage, now: Date): string | null {
  const text = m.body.trim();
  if (CARRIER_WORDS.has(text.toLowerCase())) return "";
  const numbered = text.match(/^#?(\d{1,3})(?!\d)[\s,.:-]*(.*)$/s);
  if (!numbered) {
    // A plain "thanks" needs no answer (each one is a paid text).
    if (/^(thanks|thank you|thx|ok|okay|k|got it)[.!]*$/i.test(text)) return "";
    return 'Start your reply with the step\'s number, like "12 done".';
  }
  const [, code, answer] = numbered as unknown as [string, string, string];
  const taskId = state.codes[code];
  const t = taskId ? ctx.db.select().from(task).where(eq(task.id, taskId)).get() : undefined;
  if (!t || t.doneAt) return `#${code} isn't waiting for an answer.`;
  if (NOT_BY_TEXT.has(t.kind)) return `#${code} needs an answer on the dashboard or in Discord.`;
  const msg = ctx.db
    .select({ id: message.id })
    .from(message)
    .where(and(eq(message.channel, "sms"), eq(message.taskId, t.id), isNull(message.supersededAt)))
    .orderBy(desc(message.sentAt))
    .get();
  if (!msg) return `#${code} isn't waiting for an answer.`;
  const problem = answerTask(ctx, msg.id, t, answer, now, text);
  return problem ? `#${code}: ${problem}` : null;
}
