import type { LucideIcon } from "lucide-react";
import { type ReactNode, useId } from "react";
import type { ListingStatus, PersonCard, Stats } from "../lib/api";
import { useAutopilot, useStages } from "../lib/autopilot";
import { cn, shortDate } from "../lib/utils";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "./ui/card";

/**
 * The overview's small widgets, drawn in plain HTML and SVG so they show up
 * before Recharts loads. Every colored mark sits beside a text label and a
 * number, so nothing depends on color alone.
 */

/** A card with a title and an optional one-line description. */
export function Widget({
  title,
  description,
  className,
  children,
}: {
  title: string;
  description?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Card className={cn("flex flex-col", className)}>
      <CardHeader>
        <CardTitle className="text-base">{title}</CardTitle>
        {description ? <CardDescription>{description}</CardDescription> : null}
      </CardHeader>
      <CardContent className="flex-1">{children}</CardContent>
    </Card>
  );
}

/** A headline number with a label, an icon, a line under it and an optional sparkline. */
export function KpiTile({
  label,
  value,
  sub,
  icon: Icon,
  spark,
  href,
}: {
  label: string;
  value: ReactNode;
  sub?: ReactNode;
  icon: LucideIcon;
  spark?: number[];
  href?: string;
}) {
  const body = (
    <>
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium tracking-wide text-muted-foreground uppercase">{label}</span>
        <span className="grid size-8 place-items-center rounded-lg bg-primary-soft text-primary" aria-hidden>
          <Icon className="size-4" />
        </span>
      </div>
      <div className="flex items-end justify-between gap-3">
        <span className="text-3xl font-semibold tracking-tight tabular-nums">{value}</span>
        {spark && spark.length > 1 ? <Sparkline values={spark} /> : null}
      </div>
      {sub ? <span className="text-sm text-muted-foreground">{sub}</span> : null}
    </>
  );
  const tile =
    "flex h-full flex-col gap-3 rounded-xl border bg-card p-5 shadow-sm transition-[box-shadow,transform] duration-200 ease-out";
  return href ? (
    <a href={href} className={cn(tile, "hover:-translate-y-0.5 hover:shadow-md")}>
      {body}
    </a>
  ) : (
    <div className={tile}>{body}</div>
  );
}

/** A tiny area chart of a series, for trend at a glance. The tile's text carries the numbers. */
export function Sparkline({ values, className }: { values: number[]; className?: string }) {
  const id = useId();
  const [w, h] = [96, 32];
  const max = Math.max(...values, 1);
  const step = w / (values.length - 1);
  const pts = values.map((v, i) => [i * step, h - 2 - (v / max) * (h - 4)] as const);
  const line = pts.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)}`).join(" ");
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className={cn("h-8 w-24 overflow-visible", className)} aria-hidden>
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="var(--primary)" stopOpacity="0.3" />
          <stop offset="1" stopColor="var(--primary)" stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={`${line} L${w} ${h} L0 ${h} Z`} fill={`url(#${id})`} className="hc:hidden" />
      <path d={line} fill="none" stroke="var(--primary)" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

/** A bar split into labeled parts, with a 2px gap between them, and a legend of counts under it. */
export function SegmentedBar({
  parts,
  label,
  columns = 2,
}: {
  parts: { id: string; label: string; value: number; color: string; display?: ReactNode }[];
  label: string;
  /** Legend columns; long labels need one. */
  columns?: 1 | 2;
}) {
  const total = parts.reduce((n, p) => n + p.value, 0);
  return (
    <div className="flex flex-col gap-3">
      <div className="flex h-3 gap-0.5 overflow-hidden rounded-full bg-muted" role="img" aria-label={label}>
        {total
          ? parts
              .filter((p) => p.value > 0)
              .map((p) => (
                <span
                  key={p.id}
                  className="h-full first:rounded-l-full last:rounded-r-full"
                  style={{ flexGrow: p.value, background: p.color }}
                />
              ))
          : null}
      </div>
      <ul className={cn("grid gap-x-4 gap-y-1.5 text-sm", columns === 2 && "grid-cols-2")}>
        {parts.map((p) => (
          <li key={p.id} className="flex items-center gap-2">
            <span className="size-2.5 shrink-0 rounded-full" style={{ background: p.color }} aria-hidden />
            <span className="flex-1 truncate text-muted-foreground">{p.label}</span>
            <span className="font-semibold tabular-nums">{p.display ?? p.value}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Where every listing stands, by board lane, and how much of what was found is gone. */
export function Pipeline({ stats }: { stats: Pick<Stats, "byStatus" | "open" | "removed" | "removalRate"> }) {
  const { lanes } = useStages();
  const parts = lanes.map((l) => ({
    id: l.id,
    label: l.title,
    value: (l.statuses as readonly ListingStatus[]).reduce((n, s) => n + (stats.byStatus[s] ?? 0), 0),
    color: `var(--lane-${l.id})`,
  }));
  return (
    <div className="flex flex-col gap-5">
      <SegmentedBar parts={parts} label="Listings by stage; the counts are listed below." />
      <div className="flex items-center gap-4 border-t pt-4">
        <Ring value={stats.removalRate} label="removed" />
        <p className="text-sm text-muted-foreground">
          <span className="font-semibold text-foreground tabular-nums">{stats.removed}</span> removed and{" "}
          <span className="font-semibold text-foreground tabular-nums">{stats.open}</span> still out there, not counting
          listings marked "not them".
        </p>
      </div>
    </div>
  );
}

/** Labeled bars against the biggest, largest first. `display` shows a value differently from its number. */
export function BarList({ items }: { items: { id: string; label: string; value: number; display?: ReactNode }[] }) {
  const max = Math.max(...items.map((i) => i.value), 1);
  return (
    <ol className="flex flex-col gap-3">
      {items.map((i) => (
        <li key={i.id} className="flex flex-col gap-1">
          <span className="flex justify-between gap-2 text-sm">
            <span className="truncate">{i.label}</span>
            <span className="font-semibold tabular-nums">{i.display ?? i.value}</span>
          </span>
          <span className="h-2 overflow-hidden rounded-full bg-muted" aria-hidden>
            <span className="block h-full rounded-full bg-brand" style={{ width: `${(i.value / max) * 100}%` }} />
          </span>
        </li>
      ))}
    </ol>
  );
}

/** The sites with the most open listings, as bars against the biggest. */
export function TopBrokers({ brokers }: { brokers: Stats["topBrokers"] }) {
  if (brokers.length === 0) return <p className="text-sm text-muted-foreground">No open listings anywhere.</p>;
  return <BarList items={brokers.map((b) => ({ id: b.slug, label: b.name, value: b.open }))} />;
}

/** Opt-outs waiting for their recheck: how many are late, due soon or later, and the next few. */
export function Rechecks({
  rechecks,
  personName,
}: {
  rechecks: Stats["rechecks"];
  personName: (id: string) => string;
}) {
  const counts = [
    { label: "Overdue", value: rechecks.overdue, tone: rechecks.overdue ? "text-lane-needs" : "" },
    { label: "This week", value: rechecks.thisWeek, tone: "" },
    { label: "Later", value: rechecks.later, tone: "" },
  ];
  return (
    <div className="flex flex-col gap-4">
      <dl className="grid grid-cols-3 gap-2">
        {counts.map((c) => (
          <div key={c.label} className="rounded-lg bg-muted/60 px-3 py-2">
            <dt className="text-xs text-muted-foreground">{c.label}</dt>
            <dd className={cn("text-xl font-semibold tabular-nums", c.tone)}>{c.value}</dd>
          </div>
        ))}
      </dl>
      {rechecks.next.length ? (
        <ul className="flex flex-col divide-y text-sm">
          {rechecks.next.map((r) => (
            <li key={`${r.personId}-${r.broker}-${r.dueBy}`} className="flex items-center gap-2 py-2">
              <span className="flex-1 truncate">
                {r.broker} <span className="text-muted-foreground">for {personName(r.personId)}</span>
              </span>
              <span className="text-muted-foreground tabular-nums">{shortDate(r.dueBy)}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">Nothing scheduled.</p>
      )}
    </div>
  );
}

/** A ring showing a share, with the percentage in the middle. */
export function Ring({ value, label }: { value: number | null; label: string }) {
  const r = 26;
  const c = 2 * Math.PI * r;
  const pct = value === null ? null : Math.round(value * 100);
  return (
    <div className="relative grid size-20 shrink-0 place-items-center">
      <svg viewBox="0 0 64 64" className="absolute inset-0 -rotate-90" aria-hidden>
        <circle cx="32" cy="32" r={r} fill="none" stroke="var(--muted)" strokeWidth="7" />
        {value ? (
          <circle
            cx="32"
            cy="32"
            r={r}
            fill="none"
            stroke="var(--primary)"
            strokeWidth="7"
            strokeLinecap="round"
            strokeDasharray={`${c * value} ${c}`}
          />
        ) : null}
      </svg>
      <span className="text-lg font-semibold tabular-nums">
        {pct === null ? "—" : `${pct}%`}
        <span className="sr-only"> {label}</span>
      </span>
    </div>
  );
}

const SCAN_PARTS = [
  { id: "not_found", label: "Nothing there", color: "var(--lane-removed)" },
  { id: "found", label: "Found listings", color: "var(--lane-found)" },
  { id: "blocked", label: "Blocked", color: "var(--lane-needs)" },
  { id: "error", label: "Errors", color: "var(--lane-failed)" },
] as const;

/** How much of the catalog was searched lately, and how those searches went. */
export function AgentHealth({ scans, coverage }: { scans: Stats["scanResults"]; coverage: Stats["coverage"] }) {
  const share = coverage.possible ? coverage.current / coverage.possible : null;
  const total = SCAN_PARTS.reduce((n, p) => n + scans[p.id], 0);
  const trouble = total ? (scans.blocked + scans.error) / total : 0;
  return (
    <div className="flex flex-col gap-5">
      <div className="flex items-center gap-4">
        <Ring value={share} label="of searches up to date" />
        {coverage.possible === 0 ? (
          <p className="text-sm text-muted-foreground">Nobody can be searched yet: each person needs a name.</p>
        ) : (
          <p className="text-sm text-muted-foreground">
            <span className="font-semibold text-foreground tabular-nums">{coverage.current}</span> of{" "}
            <span className="tabular-nums">{coverage.possible}</span> person-and-site searches are up to date, by each
            person's sweep schedule.
          </p>
        )}
      </div>
      <SegmentedBar
        parts={SCAN_PARTS.map((p) => ({ ...p, value: scans[p.id] }))}
        label="Search results in the last 30 days; the counts are listed below."
      />
      {trouble >= 0.25 ? (
        <p className="text-sm text-lane-needs">
          {Math.round(trouble * 100)}% of searches were blocked or failed. The Activity page shows which sites.
        </p>
      ) : null}
    </div>
  );
}

/** One person's headline numbers, on the Overview, the People page and their own page. */
export function PersonStats({ card, boxed = false }: { card: PersonCard; boxed?: boolean }) {
  const { on } = useAutopilot();
  const stats = [
    ["Open listings", card.openListings, ""],
    ["Removed this month", card.removedThisMonth, "text-lane-removed"],
    ["Removed in all", card.removedTotal, ""],
    // Nothing waits on anyone while it runs by itself.
    ...(on && !card.waitingOnYou
      ? []
      : ([["Waiting on you", card.waitingOnYou, card.waitingOnYou ? "text-lane-needs" : ""]] as const)),
  ] as const;
  return (
    <div className={cn("grid grid-cols-2 gap-3", boxed && "lg:grid-cols-4")}>
      {stats.map(([label, value, tone]) => (
        <div key={label} className={cn("flex flex-col", boxed && "rounded-xl border bg-card p-4 shadow-xs")}>
          <span className={cn("text-2xl font-semibold tabular-nums", tone)}>{value}</span>
          <span className="text-xs text-muted-foreground">{label}</span>
        </div>
      ))}
    </div>
  );
}
