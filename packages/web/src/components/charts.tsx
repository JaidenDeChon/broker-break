import type { ReactNode } from "react";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Tooltip,
  type TooltipContentProps,
  type TooltipValueType,
  XAxis,
  YAxis,
} from "recharts";
import { type Stats, type TokenReport, type Trend, useApi } from "../lib/api";
import { bucketLabel, compact, RANGE_WORDS } from "../lib/tokens";
import { shortDate } from "../lib/utils";
import { Loading } from "./page";

/**
 * The overview's Recharts charts, loaded after the rest of the page. They
 * follow docs/brand.md: lane colors from the theme, recessive axes and grid,
 * 2px lines, rounded bar ends, and a tooltip that is a raised card.
 */

/** Person series take the lane colors in a fixed order; dashes tell them apart without color. */
const SERIES = ["found", "removed", "reappeared", "submitted", "needs", "failed"].map((l) => `var(--lane-${l})`);
const DASHES = [undefined, "6 3", "2 3", "8 3 2 3", "12 4", "2 2 6 2"];

const AXIS = {
  stroke: "var(--border)",
  tick: { fill: "var(--muted-foreground)", fontSize: 12 },
  tickLine: false,
} as const;

function ChartTooltip({ active, label, payload }: TooltipContentProps<TooltipValueType, string | number>) {
  if (!active || !payload?.length) return null;
  return (
    <div className="min-w-36 rounded-lg border bg-card px-3 py-2 text-sm shadow-md">
      <p className="mb-1 text-xs font-medium text-muted-foreground">{shortDate(String(label))}</p>
      <ul className="flex flex-col gap-0.5">
        {payload.map((p) => (
          <li key={String(p.dataKey)} className="flex items-center gap-2">
            <span className="size-2 rounded-full" style={{ background: p.color }} aria-hidden />
            <span className="flex-1">{p.name}</span>
            <span className="font-semibold tabular-nums">{p.value}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Frame({ caption, children }: { caption: ReactNode; children: ReactNode }) {
  return (
    <figure className="flex flex-col gap-2">
      <div className="h-64 w-full">
        <ResponsiveContainer>{children as React.ReactElement}</ResponsiveContainer>
      </div>
      <figcaption className="text-sm text-muted-foreground">{caption}</figcaption>
    </figure>
  );
}

/** Open listings per person, as soft stepped areas. */
export function TrendChart({ days = 90 }: { days?: number }) {
  const trend = useApi<Trend>(`/trend?days=${days}`);
  if (!trend.data) return <Loading error={trend.error} />;
  const { people, points } = trend.data;
  if (people.length === 0) return <p className="text-muted-foreground">Add someone to see their trend.</p>;
  const latest = points.at(-1);
  return (
    <Frame
      caption={
        <>
          Open listings per person over the last {days} days. Today:{" "}
          {people.map((p) => `${p.name} ${latest?.[p.id] ?? 0}`).join(", ")}.
        </>
      }
    >
      <AreaChart data={points} margin={{ top: 8, right: 8, bottom: 0, left: -20 }}>
        <defs>
          {people.map((p, i) => (
            <linearGradient key={p.id} id={`trend-${i}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor={SERIES[i % SERIES.length]} stopOpacity={0.28} />
              <stop offset="1" stopColor={SERIES[i % SERIES.length]} stopOpacity={0} />
            </linearGradient>
          ))}
        </defs>
        <CartesianGrid stroke="var(--border)" strokeDasharray="3 4" vertical={false} />
        <XAxis dataKey="date" tickFormatter={shortDate} minTickGap={40} {...AXIS} />
        <YAxis allowDecimals={false} axisLine={false} {...AXIS} />
        <Tooltip content={ChartTooltip} cursor={{ stroke: "var(--muted-foreground)", strokeDasharray: "3 3" }} />
        {people.length > 1 ? (
          <Legend iconType="plainline" wrapperStyle={{ color: "var(--foreground)", fontSize: 13 }} />
        ) : null}
        {people.map((p, i) => (
          <Area
            key={p.id}
            dataKey={p.id}
            name={p.name}
            type="stepAfter"
            legendType="plainline"
            stroke={SERIES[i % SERIES.length]}
            strokeWidth={2}
            strokeDasharray={DASHES[i % DASHES.length]}
            fill={`url(#trend-${i})`}
            activeDot={{ r: 4, strokeWidth: 2, stroke: "var(--card)" }}
            isAnimationActive={false}
          />
        ))}
      </AreaChart>
    </Frame>
  );
}

/** Listings found and removed each week, side by side. */
export function WeeklyChart({ weeks }: { weeks: Stats["weeks"] }) {
  const found = weeks.reduce((n, w) => n + w.found, 0);
  const removed = weeks.reduce((n, w) => n + w.removed, 0);
  return (
    <Frame
      caption={`Over the last 12 weeks: ${found} found, ${removed} removed. Each pair of bars is one week, starting Monday.`}
    >
      <BarChart data={weeks} margin={{ top: 8, right: 8, bottom: 0, left: -20 }} barGap={2} barCategoryGap="24%">
        <CartesianGrid stroke="var(--border)" strokeDasharray="3 4" vertical={false} />
        <XAxis dataKey="week" tickFormatter={shortDate} minTickGap={24} {...AXIS} />
        <YAxis allowDecimals={false} axisLine={false} {...AXIS} />
        <Tooltip content={ChartTooltip} cursor={{ fill: "var(--muted)", opacity: 0.6 }} />
        <Legend iconType="circle" iconSize={8} wrapperStyle={{ color: "var(--foreground)", fontSize: 13 }} />
        <Bar dataKey="found" name="Found" fill="var(--lane-found)" radius={[4, 4, 0, 0]} isAnimationActive={false} />
        <Bar
          dataKey="removed"
          name="Removed"
          fill="var(--lane-removed)"
          radius={[4, 4, 0, 0]}
          isAnimationActive={false}
        />
      </BarChart>
    </Frame>
  );
}

/** One bucket's tokens: the total, then how it splits. */
function UsageTooltip({
  active,
  label,
  payload,
  range,
}: TooltipContentProps<TooltipValueType, string | number> & { range: TokenReport["range"] }) {
  const point = payload?.[0]?.payload as TokenReport["points"][number] | undefined;
  if (!active || !point) return null;
  const rows = [
    ["Tokens", point.input + point.output],
    ["Input", point.input],
    ["Output", point.output],
  ] as const;
  return (
    <div className="min-w-40 rounded-lg border bg-card px-3 py-2 text-sm shadow-md">
      <p className="mb-1 text-xs font-medium text-muted-foreground">{bucketLabel(range, String(label), "full")}</p>
      <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-0.5">
        {rows.map(([name, value], i) => (
          <div key={name} className="contents">
            <dt className={i ? "text-muted-foreground" : "flex items-center gap-2"}>
              {i ? null : <span className="size-2 rounded-full bg-primary" aria-hidden />}
              {name}
            </dt>
            <dd className={i ? "text-right tabular-nums" : "text-right font-semibold tabular-nums"}>
              {value.toLocaleString()}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

/** Tokens per hour, day or month of the chosen range, as one line; the tooltip splits input and output. */
export function UsageChart({ report }: { report: TokenReport }) {
  const { range, points, totals } = report;
  const data = points.map((p) => ({ ...p, total: p.input + p.output }));
  const words = RANGE_WORDS[range];
  return (
    <Frame
      caption={
        totals.runs === 0
          ? `No agent runs ${words.this}.`
          : `${compact(totals.tokens)} tokens ${words.this} (${compact(totals.input)} in, ${compact(totals.output)} out), by when each run started. Each point is one ${words.bucket}.`
      }
    >
      <AreaChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: -8 }}>
        <defs>
          <linearGradient id="usage-fill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="var(--primary)" stopOpacity={0.28} />
            <stop offset="1" stopColor="var(--primary)" stopOpacity={0} />
          </linearGradient>
        </defs>
        <CartesianGrid stroke="var(--border)" strokeDasharray="3 4" vertical={false} />
        <XAxis dataKey="key" tickFormatter={(k: string) => bucketLabel(range, k, "tick")} minTickGap={24} {...AXIS} />
        <YAxis allowDecimals={false} axisLine={false} tickFormatter={(v: number) => compact(v)} width={56} {...AXIS} />
        <Tooltip
          content={(p) => <UsageTooltip {...p} range={range} />}
          cursor={{ stroke: "var(--muted-foreground)", strokeDasharray: "3 3" }}
        />
        <Area
          dataKey="total"
          name="Tokens"
          type="monotone"
          stroke="var(--primary)"
          strokeWidth={2}
          fill="url(#usage-fill)"
          activeDot={{ r: 4, strokeWidth: 2, stroke: "var(--card)" }}
          isAnimationActive={false}
        />
      </AreaChart>
    </Frame>
  );
}
