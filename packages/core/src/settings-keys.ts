import { eq, sql } from "drizzle-orm";
import { audit, requirePerson } from "./audit";
import type { Context } from "./context";
import { broker } from "./db/schema";
import { PdError } from "./errors";
import { getSetting, setSetting } from "./settings";

/**
 * Settings a person may change. Check frequencies show a token-usage label,
 * which scales roughly with how many browser jobs a setting creates per month.
 */
export const USER_SETTINGS = {
  /** Re-search brokers where the person has an open listing. */
  "frequency.known_listing_days": { type: "days", default: 7 },
  /** Search every catalog broker. */
  "frequency.full_sweep_days": { type: "days", default: 30 },
  /** Send the redacted ID on file to sites that ask for one, without asking each time. */
  "optout.send_id_without_asking": { type: "boolean", default: false },
} as const;

export type UserSettingKey = keyof typeof USER_SETTINGS;
type ValueOf<K extends UserSettingKey> = (typeof USER_SETTINGS)[K]["type"] extends "days" ? number : boolean;
type DaysKey = { [K in UserSettingKey]: (typeof USER_SETTINGS)[K]["type"] extends "days" ? K : never }[UserSettingKey];

export type TokenUsage = "low" | "medium" | "high" | "very high";

/** A setting's value for a person: their override, else the household's, else the default. */
export function resolveSetting<K extends UserSettingKey>(ctx: Context, key: K, personId = ""): ValueOf<K> {
  return ((personId ? getSetting(ctx.db, key, personId) : undefined) ??
    getSetting(ctx.db, key) ??
    USER_SETTINGS[key].default) as ValueOf<K>;
}

/** Browser jobs per month per person, at a given frequency, for a catalog of `brokers` sites. */
export function tokenUsage(key: DaysKey, days: number, brokers: number): TokenUsage {
  const perMonth = (30 / days) * (key === "frequency.full_sweep_days" ? brokers : Math.ceil(brokers / 3));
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

function describe(key: UserSettingKey, value: number | boolean, brokers: number, personId: string) {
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
    scope: personId || "household",
  };
}

export function listUserSettings(ctx: Context, personId = "") {
  const brokers = catalogSize(ctx);
  return (Object.keys(USER_SETTINGS) as UserSettingKey[]).map((key) =>
    describe(key, resolveSetting(ctx, key, personId), brokers, personId),
  );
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
  if (key.startsWith("optout.")) requirePerson(ctx.actor, `change ${key}`);
  const value = parse(key, raw);
  setSetting(ctx.db, key, value, personId);
  audit(ctx.db, ctx.actor, "settings.set", "settings", key, { value, personId: personId || null });
  return describe(key, value, catalogSize(ctx), personId);
}
