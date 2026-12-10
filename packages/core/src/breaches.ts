import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { audit } from "./audit";
import type { Context } from "./context";
import { readCredential } from "./credentials";
import { breach, identifier, person } from "./db/schema";
import { PdError } from "./errors";
import { addTask, DAY, HOUR, RETRY_AFTER_HOURS } from "./job-common";
import { getSetting, setSetting } from "./settings";
import { resolveSetting } from "./settings-keys";

/**
 * Breach watch: checks each active person's email addresses against Have I
 * Been Pwned and tells them about breaches they're in. It's a plain API call,
 * so no agent or browser runs, but HIBP charges for a key. Without one the
 * check is off.
 */

const API = "https://haveibeenpwned.com/api/v3/breachedaccount/";
/** HIBP wants a user agent naming the app. It says nothing about the household. */
const USER_AGENT = "broker-break";
/** HIBP's cheapest plan allows 10 requests a minute; this stays under it. */
export const HIBP_MIN_INTERVAL_MS = 6_500;
const REQUEST_TIMEOUT_MS = 30_000;
/** The longest a 429's retry-after is waited out; past that the check gives up until later. */
const MAX_RETRY_WAIT_S = 60;
const LAST_RUN = "breach.last_run";
const LAST_ATTEMPT = "breach.last_attempt";
const LAST_ERROR = "breach.last_error";
/** How many breaches a notice names before it says "and N more". */
export const BREACHES_LISTED = 8;

/** The fields used from HIBP's breach model. Anything else, or a malformed entry, is dropped. */
const HibpBreach = z.object({
  Name: z.string().min(1).max(100),
  Title: z.string().max(200).optional(),
  Domain: z.string().max(253).nullish(),
  BreachDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullish(),
  DataClasses: z.array(z.string().max(100)).max(50).optional(),
});
type HibpBreach = z.infer<typeof HibpBreach>;

export interface BreachCheckOptions {
  key?: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  minIntervalMs?: number;
  /** Check even if the interval hasn't passed (pd breaches check). */
  force?: boolean;
}

/**
 * Whether a check is due: there's a key, the household's interval has passed,
 * and a failed check isn't still in its RETRY_AFTER_HOURS wait.
 */
export function breachCheckDue(ctx: Context, now: Date, key = readCredential(ctx, "hibp_key")): boolean {
  if (!key) return false;
  const t = (k: string) => new Date(getSetting<string>(ctx.db, k) ?? 0).getTime();
  const lastRun = t(LAST_RUN);
  const lastAttempt = t(LAST_ATTEMPT);
  if (lastAttempt > lastRun && lastAttempt + RETRY_AFTER_HOURS * HOUR > now.getTime()) return false;
  return lastRun + resolveSetting(ctx, "frequency.breach_check_days") * DAY <= now.getTime();
}

/** One check at a time in this process, whoever asks (the scheduler or Check now): HIBP limits the rate. */
let inFlight = false;
export const breachCheckRunning = () => inFlight;

export function breachStatus(ctx: Context, key = readCredential(ctx, "hibp_key")) {
  return {
    configured: Boolean(key),
    checking: inFlight,
    lastRun: getSetting<string>(ctx.db, LAST_RUN) ?? null,
    lastError: getSetting<string>(ctx.db, LAST_ERROR) || null,
  };
}

function noticeText(named: HibpBreach[]): string {
  const list = named
    .slice(0, BREACHES_LISTED)
    .map((b) => {
      const year = b.BreachDate?.slice(0, 4);
      const what = (b.DataClasses ?? []).slice(0, 4).join(", ").toLowerCase();
      return `${b.Title || b.Name}${year ? ` (${year})` : ""}${what ? `: ${what}` : ""}`;
    })
    .join("; ");
  const more =
    named.length > BREACHES_LISTED
      ? `; and ${named.length - BREACHES_LISTED} more (all of them are under Settings > Breach watch)`
      : "";
  return `An email address of this person's showed up in ${named.length === 1 ? "a data breach" : `${named.length} data breaches`}: ${list}${more}. If they still use a password from any of these sites, change it everywhere they used it, and turn on two-step sign-in.`;
}

/**
 * Looks up every email of every active person, one person at a time. Each
 * person's new breaches are saved with one notice as soon as their addresses
 * are checked, so a failure later on keeps what was found. A breach already
 * on record for the person isn't announced again, even under another address.
 * The address is never stored with a breach or put in a notice, error or the
 * audit log.
 */
export async function checkBreaches(ctx: Context, now = new Date(), opts: BreachCheckOptions = {}) {
  if (inFlight) return { checked: 0, skipped: "running" as const };
  inFlight = true;
  try {
    return await runBreachCheck(ctx, now, opts);
  } finally {
    inFlight = false;
  }
}

async function runBreachCheck(ctx: Context, now: Date, opts: BreachCheckOptions) {
  const key = opts.key ?? readCredential(ctx, "hibp_key");
  if (!key) {
    throw new PdError(
      "hibp_not_configured",
      "Breach watch needs a Have I Been Pwned API key: paste one under Settings > Breach watch (see haveibeenpwned.com/API/Key).",
    );
  }
  if (!opts.force && !breachCheckDue(ctx, now, key)) return { checked: 0, skipped: "not_due" as const };
  const doFetch = opts.fetch ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const gap = opts.minIntervalMs ?? HIBP_MIN_INTERVAL_MS;
  const stamp = now.toISOString();
  setSetting(ctx.db, LAST_ATTEMPT, stamp);

  /** Breaches for one address; null when HIBP won't look it up (400: not an address it accepts). */
  const lookup = async (address: string): Promise<HibpBreach[] | null> => {
    for (let attempt = 0; ; attempt++) {
      const res = await doFetch(`${API}${encodeURIComponent(address)}?truncateResponse=false`, {
        headers: { "hibp-api-key": key, "user-agent": USER_AGENT },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      }).catch(() => {
        // The error would carry the URL, which holds the address.
        throw new PdError("hibp_error", "Couldn't reach Have I Been Pwned.");
      });
      if (res.status === 404) return [];
      if (res.status === 400) return null;
      if (res.ok) {
        const body: unknown = await res.json().catch(() => null);
        if (!Array.isArray(body))
          throw new PdError("hibp_error", "Have I Been Pwned sent an answer that isn't a list.");
        return body.flatMap((b) => {
          const p = HibpBreach.safeParse(b);
          return p.success ? [p.data] : [];
        });
      }
      const wait = Number(res.headers.get("retry-after")) || 2;
      if (res.status === 429 && attempt < 2 && wait <= MAX_RETRY_WAIT_S) {
        await sleep(wait * 1000 + 500);
        continue;
      }
      if (res.status === 401) throw new PdError("hibp_key_invalid", "Have I Been Pwned didn't accept the API key.");
      throw new PdError("hibp_error", `Have I Been Pwned answered ${res.status}.`);
    }
  };

  const emails = ctx.db
    .select({ id: identifier.id, personId: identifier.personId, sealed: identifier.valueSealed })
    .from(identifier)
    .innerJoin(person, eq(person.id, identifier.personId))
    .where(and(eq(identifier.kind, "email"), eq(person.active, true)))
    .all();
  const byPerson = new Map<string, typeof emails>();
  for (const e of emails) byPerson.set(e.personId, [...(byPerson.get(e.personId) ?? []), e]);

  const outcome: { personId: string; newBreaches: string[]; task: string }[] = [];
  let checked = 0;
  let refused = 0;
  try {
    for (const [personId, theirs] of byPerson) {
      const hits: { identifierId: string; b: HibpBreach }[] = [];
      for (const e of theirs) {
        if (checked + refused > 0) await sleep(gap);
        const found = await lookup(ctx.vault.open(e.sealed, "identifier.value.email"));
        if (found === null) refused++;
        else checked++;
        for (const b of found ?? []) hits.push({ identifierId: e.id, b });
      }
      ctx.db.transaction((tx) => {
        const rows = tx
          .select({ i: breach.identifierId, n: breach.name })
          .from(breach)
          .where(eq(breach.personId, personId))
          .all();
        const known = new Set(rows.map((r) => `${r.i}|${r.n}`));
        const announced = new Set(rows.map((r) => r.n));
        for (const { identifierId, b } of hits) {
          if (known.has(`${identifierId}|${b.Name}`)) continue;
          tx.insert(breach)
            .values({
              personId,
              identifierId,
              name: b.Name,
              title: (b.Title || b.Name).slice(0, 100),
              domain: b.Domain || null,
              breachDate: b.BreachDate ?? null,
              dataClasses: b.DataClasses ?? [],
              firstSeen: stamp,
            })
            .onConflictDoNothing()
            .run();
        }
        // The same breach on two of their addresses is named once, and never twice across runs.
        const named = [...new Map(hits.filter((h) => !announced.has(h.b.Name)).map((h) => [h.b.Name, h.b])).values()];
        if (!named.length) return;
        const task = addTask(tx, stamp, { kind: "notice", personId, notes: noticeText(named) });
        outcome.push({ personId, newBreaches: named.map((b) => b.Name), task });
      });
    }
    ctx.db.transaction((tx) => {
      setSetting(tx, LAST_RUN, stamp);
      setSetting(tx, LAST_ERROR, "");
      audit(tx, ctx.actor, "breach.check", "breach", null, {
        checked,
        refused,
        people: outcome.map((o) => ({ personId: o.personId, newBreaches: o.newBreaches.length })),
      });
    });
  } catch (e) {
    setSetting(ctx.db, LAST_ERROR, (e as Error).message);
    audit(ctx.db, ctx.actor, "breach.check", "breach", null, {
      checked,
      error: (e as PdError).code ?? "error",
      people: outcome.map((o) => ({ personId: o.personId, newBreaches: o.newBreaches.length })),
    });
    throw e;
  }
  return { checked, ...(refused ? { refused } : {}), people: outcome };
}

/** Breaches on record, most recent breach first. Says which person, never which address. */
export function listBreaches(ctx: Context, personId?: string) {
  return ctx.db
    .select({
      personId: breach.personId,
      name: breach.name,
      title: breach.title,
      domain: breach.domain,
      breachDate: breach.breachDate,
      dataClasses: breach.dataClasses,
      firstSeen: breach.firstSeen,
    })
    .from(breach)
    .where(personId ? eq(breach.personId, personId) : undefined)
    .all()
    .sort((a, b) => (b.breachDate ?? "").localeCompare(a.breachDate ?? ""));
}
