import { type Monthly, type MonthlyChannel, useApi } from "./api";

/** How often the page looks again while a message is going out. */
export const SENDING_POLL_MS = 2_000;

/** Where the monthly message stands. */
export const useMonthly = () =>
  useApi<Monthly>("/monthly", { refetchInterval: (q) => (q.state.data?.sending ? SENDING_POLL_MS : false) });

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
  switched_off: "Nothing goes out while the Agent is off.",
  nobody: "Nothing goes out until someone is being protected.",
} as const;

/** "2026-12" → "December". */
export const monthName = (month: string) =>
  new Date(`${month}-01T00:00:00Z`).toLocaleDateString(undefined, { month: "long", timeZone: "UTC" });

/** "2027-01-01" → "January 1". A calendar day, so it's the same day everywhere. */
const monthDay = (day: string) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, { month: "long", day: "numeric", timeZone: "UTC" });

/** When the next one goes: a day, or the next hourly check once that day has come. */
export const nextWhen = (next: NonNullable<Monthly["next"]>) =>
  next.due ? "at the next check, within the hour" : `on ${monthDay(next.on)}`;

/** A message as it's shown here: without Discord's marks for bold. */
export const plainText = (body: string) => body.replace(/\*\*/g, "");
