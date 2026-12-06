import { CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { type Trend, useApi } from "../lib/api";
import { shortDate } from "../lib/utils";
import { Loading } from "./page";

/** One line per person; colors come from the theme, so they meet its contrast. */
const SERIES = ["found", "removed", "reappeared", "submitted", "needs", "failed"].map((l) => `var(--lane-${l})`);
const DASHES = [undefined, "6 3", "2 3", "8 3 2 3", "12 4", "2 2 6 2"];

export function TrendChart({ days = 90 }: { days?: number }) {
  const trend = useApi<Trend>(`/trend?days=${days}`);
  if (!trend.data) return <Loading error={trend.error} />;
  const { people, points } = trend.data;
  if (people.length === 0) return <p className="text-muted-foreground">Add someone to see their trend.</p>;
  const latest = points.at(-1);
  return (
    <figure className="flex flex-col gap-2">
      <div className="h-64 w-full">
        <ResponsiveContainer>
          <LineChart data={points} margin={{ top: 8, right: 16, bottom: 0, left: -16 }}>
            <CartesianGrid stroke="var(--border)" vertical={false} />
            <XAxis
              dataKey="date"
              tickFormatter={shortDate}
              stroke="var(--muted-foreground)"
              tick={{ fill: "var(--muted-foreground)", fontSize: 12 }}
              minTickGap={32}
            />
            <YAxis
              allowDecimals={false}
              stroke="var(--muted-foreground)"
              tick={{ fill: "var(--muted-foreground)", fontSize: 12 }}
            />
            <Tooltip
              labelFormatter={(d) => shortDate(String(d))}
              contentStyle={{
                background: "var(--card)",
                border: "1px solid var(--border)",
                color: "var(--foreground)",
              }}
            />
            <Legend wrapperStyle={{ color: "var(--foreground)" }} />
            {people.map((p, i) => (
              <Line
                key={p.id}
                dataKey={p.id}
                name={p.name}
                type="stepAfter"
                legendType="plainline"
                dot={false}
                strokeWidth={2}
                stroke={SERIES[i % SERIES.length]}
                // Dashes tell the lines apart without relying on color.
                strokeDasharray={DASHES[i % DASHES.length]}
                // The legend draws each line's dash too, so it doesn't rely on color.
                isAnimationActive={false}
              />
            ))}
          </LineChart>
        </ResponsiveContainer>
      </div>
      <figcaption className="text-sm text-muted-foreground">
        Open listings per person over the last {days} days. Today:{" "}
        {people.map((p) => `${p.name} ${latest?.[p.id] ?? 0}`).join(", ")}.
      </figcaption>
    </figure>
  );
}
