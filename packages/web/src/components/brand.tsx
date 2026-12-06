import { useId } from "react";
import { cn } from "../lib/utils";

/**
 * The Broker Break mark: a chain link snapped in two, on the brand gradient.
 * docs/brand.md has the rules for using it.
 */
export function BrandMark({ className }: { className?: string }) {
  const id = useId();
  return (
    <svg viewBox="0 0 32 32" className={cn("size-8 shrink-0", className)} aria-hidden>
      <defs>
        <linearGradient id={`${id}-fill`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="var(--brand-from)" />
          <stop offset="1" stopColor="var(--brand-to)" />
        </linearGradient>
      </defs>
      <rect width="32" height="32" rx="9" fill={`url(#${id}-fill)`} />
      <rect x="0.5" y="0.5" width="31" height="31" rx="8.5" fill="none" stroke="white" strokeOpacity="0.18" />
      {/* One chain link, snapped through the middle, tilted on the diagonal. */}
      <g
        transform="rotate(-45 16 16)"
        fill="none"
        stroke="var(--brand-ink)"
        strokeWidth="2.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M13.6 11.5H11a4.5 4.5 0 0 0 0 9h2.6" />
        <path d="M18.4 11.5H21a4.5 4.5 0 0 1 0 9h-2.6" />
        <path d="M16 8.6V6.8M16 25.2v-1.8M13 7.6l-.8-1.4M19 24.4l.8 1.4" strokeWidth="1.8" />
      </g>
    </svg>
  );
}

/** The mark beside the name. "Break" carries the brand color. */
export function Wordmark({ className }: { className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-2.5", className)}>
      <BrandMark />
      <span className="text-[1.05rem] font-semibold tracking-tight">
        Broker <span className="font-bold text-primary">Break</span>
      </span>
    </span>
  );
}
