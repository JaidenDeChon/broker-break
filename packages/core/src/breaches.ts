import { existsSync, readFileSync } from "node:fs";
import { and, eq, inArray } from "drizzle-orm";
import { audit } from "./audit";
import type { Context } from "./context";
import { breach, identifier, person } from "./db/schema";
import { PdError } from "./errors";
import { addTask, DAY } from "./job-common";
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
const LAST_RUN = "breach.last_run";
const LAST_ERROR = "breach.last_error";
/** How many breaches a notice names before it says "and N more". */
const LISTED = 8;

/** The HIBP key: HIBP_API_KEY, or the hibp_key Compose secret. Empty means breach watch is off. */
export function readHibpKey(env: Record<string, string | undefined> = process.env): string {
  const file = env.PD_HIBP_KEY_FILE ?? "/run/secrets/hibp_key";
  return (env.HIBP_API_KEY ?? (existsSync(file) ? readFileSync(file, "utf8") : "")).trim();
}

export interface BreachCheckOptions {
  key?: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  minIntervalMs?: number;
  /** Check even if the interval hasn't passed (pd breaches check). */
  force?: boolean;
}

interface HibpBreach {
  Name: string;
  Title?: string;
  Domain?: string;
  BreachDate?: string;
  DataClasses?: string[];
}

/** Whether a check is due: there's a key and the household's interval has passed. */
export function breachCheckDue(ctx: Context, now: Date, key = readHibpKey()): boolean {
  if (!key) return false;
  const last = getSetting<string>(ctx.db, LAST_RUN);
  return !last || new Date(last).getTime() + resolveSetting(ctx, "frequency.breach_check_days") * DAY <= now.getTime();
}

export function breachStatus(ctx: Context, key = readHibpKey()) {
  return {
    configured: Boolean(key),
    lastRun: getSetting<string>(ctx.db, LAST_RUN) ?? null,
    lastError: getSetting<string>(ctx.db, LAST_ERROR) || null,
  };
}

/**
 * Looks up every email of every active person. New breaches are stored and
 * each person gets one notice naming them. The address is never stored with
 * a breach or put in a notice or the audit log.
 */
export async function checkBreaches(ctx: Context, now = new Date(), opts: BreachCheckOptions = {}) {
  const key = opts.key ?? readHibpKey();
  if (!key) {
    throw new PdError(
      "hibp_not_configured",
      "Breach watch needs a Have I Been Pwned API key in secrets/hibp_key (see haveibeenpwned.com/API/Key).",
    );
  }
  if (!opts.force && !breachCheckDue(ctx, now, key)) return { checked: 0, skipped: "not_due" as const };
  const doFetch = opts.fetch ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const gap = opts.minIntervalMs ?? HIBP_MIN_INTERVAL_MS;

  const emails = ctx.db
    .select({ id: identifier.id, personId: identifier.personId, sealed: identifier.valueSealed })
    .from(identifier)
    .innerJoin(person, eq(person.id, identifier.personId))
    .where(and(eq(identifier.kind, "email"), eq(person.active, true)))
    .all();

  const lookup = async (address: string): Promise<HibpBreach[]> => {
    for (let attempt = 0; ; attempt++) {
      const res = await doFetch(`${API}${encodeURIComponent(address)}?truncateResponse=false`, {
        headers: { "hibp-api-key": key, "user-agent": USER_AGENT },
      });
      if (res.status === 404) return [];
      if (res.ok) return (await res.json()) as HibpBreach[];
      if (res.status === 429 && attempt < 2) {
        await sleep((Number(res.headers.get("retry-after")) || 2) * 1000 + 500);
        continue;
      }
      // Errors name the status only: the request URL holds the address.
      if (res.status === 401) throw new PdError("hibp_key_invalid", "Have I Been Pwned didn't accept the API key.");
      throw new PdError("hibp_error", `Have I Been Pwned answered ${res.status}.`);
    }
  };

  const found = new Map<string, { identifierId: string; b: HibpBreach }[]>();
  let checked = 0;
  try {
    for (const [i, e] of emails.entries()) {
      if (i > 0) await sleep(gap);
      const address = ctx.vault.open(e.sealed, "identifier.value.email");
      for (const b of await lookup(address)) {
        if (typeof b?.Name !== "string" || !b.Name) continue;
        found.set(e.personId, [...(found.get(e.personId) ?? []), { identifierId: e.id, b }]);
      }
      checked++;
    }
  } catch (e) {
    setSetting(ctx.db, LAST_ERROR, (e as Error).message);
    audit(ctx.db, ctx.actor, "breach.check", "breach", null, { checked, error: (e as PdError).code ?? "error" });
    throw e;
  }

  const stamp = now.toISOString();
  const outcome: { personId: string; newBreaches: string[]; task: string }[] = [];
  ctx.db.transaction((tx) => {
    for (const [personId, hits] of found) {
      const known = new Set(
        tx
          .select({ i: breach.identifierId, n: breach.name })
          .from(breach)
          .where(
            inArray(
              breach.identifierId,
              hits.map((h) => h.identifierId),
            ),
          )
          .all()
          .map((r) => `${r.i}|${r.n}`),
      );
      const fresh = hits.filter((h) => !known.has(`${h.identifierId}|${h.b.Name}`));
      for (const { identifierId, b } of fresh) {
        tx.insert(breach)
          .values({
            personId,
            identifierId,
            name: b.Name.slice(0, 100),
            title: (b.Title || b.Name).slice(0, 100),
            domain: b.Domain || null,
            breachDate: b.BreachDate ?? null,
            dataClasses: (b.DataClasses ?? []).filter((d) => typeof d === "string").slice(0, 30),
            firstSeen: stamp,
          })
          .onConflictDoNothing()
          .run();
      }
      // The same breach on two of their addresses is named once.
      const named = [...new Map(fresh.map((h) => [h.b.Name, h.b])).values()];
      if (!named.length) continue;
      const list = named
        .slice(0, LISTED)
        .map((b) => {
          const year = b.BreachDate?.slice(0, 4);
          const what = (b.DataClasses ?? []).slice(0, 4).join(", ").toLowerCase();
          return `${b.Title || b.Name}${year ? ` (${year})` : ""}${what ? `: ${what}` : ""}`;
        })
        .join("; ");
      const more = named.length > LISTED ? `; and ${named.length - LISTED} more (pd breaches list)` : "";
      const task = addTask(tx, stamp, {
        kind: "notice",
        personId,
        notes: `An email address of this person's showed up in ${named.length === 1 ? "a data breach" : `${named.length} data breaches`}: ${list}${more}. If they still use a password from any of these sites, change it everywhere they used it, and turn on two-step sign-in.`,
      });
      outcome.push({ personId, newBreaches: named.map((b) => b.Name), task });
    }
    setSetting(tx, LAST_RUN, stamp);
    setSetting(tx, LAST_ERROR, "");
    audit(tx, ctx.actor, "breach.check", "breach", null, {
      checked,
      people: outcome.map((o) => ({ personId: o.personId, newBreaches: o.newBreaches.length })),
    });
  });
  return { checked, people: outcome };
}

/** Breaches on record, newest first. Says which person, never which address. */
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
