import type { MonthlyChannel } from "./api";

/** Where the monthly message can go, in the order it's offered. */
export const CHANNEL_LABEL: Record<MonthlyChannel, string> = {
  email: "Email",
  discord: "Discord",
  sms: "Text message",
};

/** The same places, at the end of "Your results go out on the 1st". */
export const CHANNEL_WAY: Record<MonthlyChannel, string> = {
  email: "by email",
  discord: "on Discord",
  sms: "by text message",
};

/** Why nothing goes out though it's turned on. */
export const PAUSED = {
  switched_off: "Nothing goes out while Broker Break is switched off.",
  nobody: "Nothing goes out until someone is being protected.",
} as const;

/** "2026-12" → "December". */
export const monthName = (month: string) =>
  new Date(`${month}-01T00:00:00Z`).toLocaleDateString(undefined, { month: "long", timeZone: "UTC" });

/** "2027-01-01" → "January 1". A calendar day, so it's the same day everywhere. */
export const monthDay = (day: string) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, { month: "long", day: "numeric", timeZone: "UTC" });

/** A message as it's shown here: without Discord's marks for bold. */
export const plainText = (body: string) => body.replace(/\*\*/g, "");
