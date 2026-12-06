import { audit } from "./audit";
import type { Context } from "./context";
import { PdError } from "./errors";
import { FREQUENCY_DEFAULTS } from "./jobs";
import { getSetting, setSetting } from "./settings";

/**
 * Settings a person may change, with their token-usage label. Labels are
 * rough: they scale with how many browser jobs a setting creates per month.
 */
export const USER_SETTINGS = {
  "frequency.known_listing_days": { kind: "days", default: FREQUENCY_DEFAULTS["frequency.known_listing_days"] },
  "frequency.full_sweep_days": { kind: "days", default: FREQUENCY_DEFAULTS["frequency.full_sweep_days"] },
} as const;

export type UserSettingKey = keyof typeof USER_SETTINGS;

export type TokenUsage = "low" | "medium" | "high" | "very high";

/** Browser jobs per month per person, at a given frequency, for a catalog of `brokers` sites. */
export function tokenUsage(key: UserSettingKey, days: number, brokers = 30): TokenUsage {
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

export function listUserSettings(ctx: Context, personId = "") {
  return (Object.keys(USER_SETTINGS) as UserSettingKey[]).map((key) => {
    const value =
      (personId ? getSetting<number>(ctx.db, key, personId) : undefined) ??
      getSetting<number>(ctx.db, key) ??
      USER_SETTINGS[key].default;
    return {
      key,
      value,
      default: USER_SETTINGS[key].default,
      tokenUsage: tokenUsage(key, value),
      scope: personId || "household",
    };
  });
}

export function setUserSetting(ctx: Context, key: string, raw: string, personId = "") {
  assertKey(key);
  const days = Number(raw);
  if (!Number.isInteger(days) || days < 1 || days > 90) {
    throw new PdError("invalid_setting", "Check frequencies are whole days from 1 to 90.");
  }
  setSetting(ctx.db, key, days, personId);
  audit(ctx.db, ctx.actor, "settings.set", "settings", key, { value: days, personId: personId || null });
  return { key, value: days, tokenUsage: tokenUsage(key, days), scope: personId || "household" };
}
