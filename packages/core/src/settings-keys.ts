import { eq, sql } from "drizzle-orm";
import { audit, requirePerson } from "./audit";
import type { Context } from "./context";
import { credentialSource } from "./credentials";
import { broker } from "./db/schema";
import { PdError } from "./errors";
import { deleteSetting, getSetting, setSetting } from "./settings";

/**
 * Settings a person may change. Check frequencies show a token-usage label,
 * which scales roughly with how many browser jobs a setting creates per month.
 */
export const USER_SETTINGS = {
  /** Re-search brokers where the person has an open listing. */
  "frequency.known_listing_days": { type: "days", default: 7 },
  /** Search every catalog broker. */
  "frequency.full_sweep_days": { type: "days", default: 30 },
  /** Search the open web for the person, to find sites the catalog doesn't cover. */
  "frequency.web_search_days": { type: "days", default: 30 },
  /** Look for data brokers the catalog is missing. One search for the whole household. */
  "frequency.new_broker_watch_days": { type: "days", default: 30, household: true },
  /** Check everyone's email addresses against Have I Been Pwned. Needs an HIBP key; no agent runs. */
  "frequency.breach_check_days": { type: "days", default: 7, household: true },
  /** Send the redacted ID on file to sites that ask for one, without asking each time. */
  "optout.send_id_without_asking": { type: "boolean", default: false },
  /** Give a company the address, phone or date of birth it asks for when a name and email found nothing. */
  "letters.share_details": { type: "boolean", default: false },
  /** Claude Code runs on the person's computer (scripts/host-agent.sh) instead of in the container. */
  "agent.on_host": { type: "boolean", default: false, household: true },
  /**
   * The agent may watch the ad a site asks for before it shows its results
   * (AGENTS.md rule 13). Off: ad walls are only ever hidden. In Settings > The
   * agent's browser, so it isn't listed with the rest.
   */
  "agent.watch_ads": { type: "boolean", default: false, household: true, unlisted: true },
  /** The agent tries a simple picture CAPTCHA twice before handing it to a person (AGENTS.md rule 3). */
  "captcha.agent_tries": { type: "boolean", default: true, household: true },
  /**
   * While Broker Break is switched on, still ask a person to pass a check in the
   * agent's browser. Off: the agent moves on at once, and the site is tried again later.
   */
  "captcha.ask_me": { type: "boolean", default: false, household: true },
  /**
   * The agent's browser tells sites not to sell or share what they see (Global
   * Privacy Control). Chromium does so only during opt-outs, since the extra
   * header could make a bot check more suspicious of a search.
   */
  "agent.privacy_signal": { type: "boolean", default: false, household: true, unlisted: true },
} as const;

/** Settings only a person may change: they decide what is sent, and where. */
const PERSON_ONLY = ["optout.", "agent.", "captcha.", "letters."];

export type UserSettingKey = keyof typeof USER_SETTINGS;
type ValueOf<K extends UserSettingKey> = (typeof USER_SETTINGS)[K]["type"] extends "days" ? number : boolean;
type DaysKey = { [K in UserSettingKey]: (typeof USER_SETTINGS)[K]["type"] extends "days" ? K : never }[UserSettingKey];

/** "none": the check runs without an agent, so it uses no Claude tokens. */
export type TokenUsage = "none" | "low" | "medium" | "high" | "very high";

/** A setting's value for a person: their override, else the household's, else the default. */
export function resolveSetting<K extends UserSettingKey>(ctx: Context, key: K, personId = ""): ValueOf<K> {
  return ((personId && !householdOnly(key) ? getSetting(ctx.db, key, personId) : undefined) ??
    getSetting(ctx.db, key) ??
    USER_SETTINGS[key].default) as ValueOf<K>;
}

const householdOnly = (key: UserSettingKey) => "household" in USER_SETTINGS[key];

/** A web search job runs several searches and reads many pages: about this many broker searches' worth. */
const WEB_JOB_WEIGHT = 10;

/** Browser jobs one run of a setting's check creates, for a catalog of `brokers` sites. */
const JOBS_PER_RUN: Record<DaysKey, (brokers: number) => number> = {
  "frequency.full_sweep_days": (brokers) => brokers,
  // Open listings are on a fraction of brokers; a third is a fair guess.
  "frequency.known_listing_days": (brokers) => Math.ceil(brokers / 3),
  "frequency.web_search_days": () => WEB_JOB_WEIGHT,
  "frequency.new_broker_watch_days": () => WEB_JOB_WEIGHT,
  "frequency.breach_check_days": () => 0,
};

/** Browser jobs per month per person, at a given frequency, for a catalog of `brokers` sites. */
export function tokenUsage(key: DaysKey, days: number, brokers: number): TokenUsage {
  const perMonth = (30 / days) * JOBS_PER_RUN[key](brokers);
  if (perMonth === 0) return "none";
  if (perMonth <= 40) return "low";
  if (perMonth <= 150) return "medium";
  if (perMonth <= 450) return "high";
  return "very high";
}

function assertKey(key: string): asserts key is UserSettingKey {
  if (!(key in USER_SETTINGS)) {
    throw new PdError("unknown_setting", `"${key}" isn't a setting.`, { allowed: Object.keys(USER_SETTINGS) });
  }
}

const isDays = (key: UserSettingKey): key is DaysKey => USER_SETTINGS[key].type === "days";

function catalogSize(ctx: Context): number {
  return ctx.db.select({ n: sql<number>`count(*)` }).from(broker).where(eq(broker.inCatalog, true)).get()?.n ?? 0;
}

/** The frequencies a settings screen offers, from daily to every 90 days. */
export const DAY_CHOICES = [1, 3, 7, 14, 30, 60, 90] as const;

function describe(ctx: Context, key: UserSettingKey, value: number | boolean, brokers: number, personId: string) {
  return {
    key,
    value,
    default: USER_SETTINGS[key].default,
    ...(isDays(key)
      ? {
          tokenUsage: tokenUsage(key, value as number, brokers),
          // A value set with pd that isn't a usual choice is listed too, so a screen shows it as it is.
          choices: [...new Set([...DAY_CHOICES, value as number])]
            .sort((a, b) => a - b)
            .map((days) => ({ days, tokenUsage: tokenUsage(key, days, brokers) })),
        }
      : {}),
    scope: householdOnly(key) ? "household" : personId || "household",
    /** For one person: whether they have their own value, or follow the household's. */
    ...(personId ? { overridden: getSetting(ctx.db, key, personId) !== undefined } : {}),
    ...(key === "frequency.breach_check_days" && !credentialSource(ctx, "hibp_key")
      ? { off: "Off until a Have I Been Pwned key is added under Settings > Breach watch." }
      : {}),
  };
}

export function listUserSettings(ctx: Context, personId = "") {
  const brokers = catalogSize(ctx);
  return (Object.keys(USER_SETTINGS) as UserSettingKey[])
    .filter((key) => !(personId && householdOnly(key)) && !("unlisted" in USER_SETTINGS[key]))
    .map((key) => describe(ctx, key, resolveSetting(ctx, key, personId), brokers, personId));
}

function parse(key: UserSettingKey, raw: string): number | boolean {
  if (isDays(key)) {
    const days = Number(raw);
    if (!Number.isInteger(days) || days < 1 || days > 90) {
      throw new PdError("invalid_setting", "Check frequencies are whole days from 1 to 90.");
    }
    return days;
  }
  if (raw === "true" || raw === "false") return raw === "true";
  throw new PdError("invalid_setting", `${key} is true or false.`);
}

export function setUserSetting(ctx: Context, key: string, raw: string, personId = "") {
  assertKey(key);
  if (PERSON_ONLY.some((p) => key.startsWith(p))) requirePerson(ctx.actor, `change ${key}`);
  if (personId && householdOnly(key)) {
    throw new PdError("household_setting", `${key} is set for the whole household, not per person.`);
  }
  const value = parse(key, raw);
  setSetting(ctx.db, key, value, personId);
  audit(ctx.db, ctx.actor, "settings.set", "settings", key, { value, personId: personId || null });
  return describe(ctx, key, value, catalogSize(ctx), personId);
}

/** Drops a person's own value, so they follow the household's again. */
export function clearPersonSetting(ctx: Context, key: string, personId: string) {
  assertKey(key);
  if (PERSON_ONLY.some((p) => key.startsWith(p))) requirePerson(ctx.actor, `change ${key}`);
  if (!personId) throw new PdError("bad_request", "Name the person whose setting to reset.");
  deleteSetting(ctx.db, key, personId);
  audit(ctx.db, ctx.actor, "settings.reset", "settings", key, { personId });
  return describe(ctx, key, resolveSetting(ctx, key, personId), catalogSize(ctx), personId);
}
