import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";

export const cn = (...inputs: ClassValue[]) => twMerge(clsx(inputs));

const DAY = 86_400_000;

/** "Dec 5" or "Dec 5, 2025" for another year. */
export function shortDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return d.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(d.getFullYear() !== new Date().getFullYear() ? { year: "numeric" } : {}),
  });
}

export function dateTime(iso: string | null | undefined): string {
  return iso ? new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "—";
}

export const daysSince = (iso: string, now = Date.now()) => Math.max(0, Math.floor((now - Date.parse(iso)) / DAY));

/** "match" → "Match", "not_match" → "Not match", "personId" → "Person id". */
export const humanize = (s: string) => {
  const words = s
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/_/g, " ")
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

const METHOD_LABELS: Record<string, string> = {
  form: "A form on the site",
  email: "By email",
  mail: "By letter",
  phone: "By phone",
  drop: "California's DROP",
  account: "In the person's own account",
  parent: "Through its parent site",
};

/** Plain words for how an opt-out is filed. */
export const methodLabel = (m: string) => METHOD_LABELS[m] ?? humanize(m);
