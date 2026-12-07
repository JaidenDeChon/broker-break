import type { UsageRange } from "./api";

/** Words and labels for the Activity page's token use. */

const COMPACT = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
/** 1234567 → "1.2M". */
export const compact = (n: number) => COMPACT.format(n);

export const RANGES: { id: UsageRange; label: string }[] = [
  { id: "day", label: "Day" },
  { id: "week", label: "Week" },
  { id: "month", label: "Month" },
  { id: "year", label: "Year" },
];

/** How a sentence names a range, the one before it, and one of its points. */
export const RANGE_WORDS: Record<UsageRange, { this: string; previous: string; bucket: string }> = {
  day: { this: "in the last 24 hours", previous: "the 24 hours before", bucket: "hour" },
  week: { this: "in the last 7 days", previous: "the 7 days before", bucket: "day" },
  month: { this: "in the last 30 days", previous: "the 30 days before", bucket: "day" },
  year: { this: "in the last 12 months", previous: "the 12 months before", bucket: "month" },
};

/**
 * A bucket's key ("2026-12-09T13", "2026-12-09" or "2026-12", already in the
 * viewer's local time) as an axis tick or a tooltip heading. Read as UTC so
 * the browser doesn't shift it again.
 */
export function bucketLabel(range: UsageRange, key: string, style: "tick" | "full"): string {
  const utc = { timeZone: "UTC" } as const;
  if (range === "day") {
    const d = new Date(`${key}:00:00Z`);
    const hour = d.toLocaleTimeString(undefined, { ...utc, hour: "numeric" });
    return style === "tick"
      ? hour
      : `${d.toLocaleDateString(undefined, { ...utc, month: "short", day: "numeric" })}, ${hour}`;
  }
  if (range === "year") {
    const d = new Date(`${key}-01T00:00:00Z`);
    return d.toLocaleDateString(undefined, { ...utc, month: style === "tick" ? "short" : "long", year: "numeric" });
  }
  const d = new Date(`${key}T00:00:00Z`);
  return d.toLocaleDateString(undefined, {
    ...utc,
    ...(range === "week" || style === "full" ? { weekday: "short" } : {}),
    month: "short",
    day: "numeric",
  });
}

/** Job kinds as people say them. */
export const JOB_KINDS: Record<string, string> = {
  scan: "Searches",
  recheck: "Rechecks",
  opt_out: "Opt-outs",
  confirm_email: "Email confirmations",
  discover: "Web searches",
  watch: "New-site watch",
  draft: "Opt-out drafts",
  no_job: "Runs that found no job",
};
