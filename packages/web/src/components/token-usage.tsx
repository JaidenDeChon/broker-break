import { Coins, Gauge, Receipt, TriangleAlert } from "lucide-react";
import { lazy, Suspense, useState } from "react";
import { type AgentInfo, type TokenReport, type UsageRange, useApi } from "../lib/api";
import { useNames } from "../lib/people";
import { compact, JOB_KINDS, RANGE_WORDS, RANGES } from "../lib/tokens";
import { Loading } from "./page";
import { Segmented } from "./ui/segmented";
import { BarList, KpiTile, SegmentedBar, Widget } from "./widgets";

// Recharts loads after the rest of the page, as on the overview.
const UsageChart = lazy(() => import("./charts").then((m) => ({ default: m.UsageChart })));

/**
 * Series colors in the provider list's order, so each AI keeps its color whatever the ranking. Pink and red
 * look alike in some themes, so the sixth is the primary blue instead of the failed lane's red.
 */
const SERIES = [
  ...["submitted", "found", "removed", "reappeared", "needs"].map((l) => `var(--lane-${l})`),
  "var(--primary)",
];

const percent = (part: number, whole: number) => (whole ? `${Math.round((part / whole) * 100)}%` : "—");
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** "Up 12% on the 7 days before", or nothing to compare with. */
function change(now: number, before: number, previous: string) {
  if (before === 0) return now ? `None in ${previous}` : "No runs to compare with";
  const pct = Math.round(((now - before) / before) * 100);
  return pct === 0 ? `Same as ${previous}` : `${pct > 0 ? "Up" : "Down"} ${Math.abs(pct)}% on ${previous}`;
}

function Kpis({ report }: { report: TokenReport }) {
  const t = report.totals;
  const words = RANGE_WORDS[report.range];
  const perJob = t.reportedJobs ? Math.round(t.tokens / t.reportedJobs) : null;
  return (
    <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
      <KpiTile
        label="Tokens used"
        icon={Coins}
        value={compact(t.tokens)}
        spark={report.points.map((p) => p.input + p.output)}
        sub={change(t.tokens, t.previousTokens, words.previous)}
      />
      <KpiTile
        label="Per job"
        icon={Gauge}
        value={perJob === null ? "—" : compact(perJob)}
        sub={
          t.reportedJobs
            ? `Average over ${plural(t.reportedJobs, "job")}; ${percent(t.cached, t.input)} of input was cached`
            : "No jobs with a token count yet"
        }
      />
      <KpiTile
        label="Reported cost"
        icon={Receipt}
        value={t.costRuns ? `$${t.costUsd.toFixed(2)}` : "—"}
        sub={
          t.costRuns
            ? `Claude Code's figure for ${plural(t.costRuns, "run")}; a subscription isn't billed per token`
            : "Only Claude Code reports a cost; other AIs show tokens only"
        }
      />
      <KpiTile
        label="Runs not counted"
        icon={TriangleAlert}
        value={t.unreported}
        sub={
          t.unreported
            ? "The AI didn't report tokens, or the run stopped first"
            : t.runs
              ? `All ${plural(t.runs, "run")} reported their tokens`
              : `No agent runs ${words.this}`
        }
      />
    </div>
  );
}

/** Where the tokens went, by job kind or by person. Runs are split evenly over their jobs. */
function Breakdown({ report }: { report: TokenReport }) {
  const [by, setBy] = useState<"kind" | "person">("kind");
  const { personName } = useNames();
  const rows = by === "kind" ? report.byKind : report.byPerson;
  const label = (id: string) => (by === "kind" ? (JOB_KINDS[id] ?? id) : personName(id || null));
  return (
    <div className="flex flex-col gap-4">
      <Segmented
        label="Split tokens by"
        options={[
          { id: "kind", label: "Job type" },
          { id: "person", label: "Person" },
        ]}
        value={by}
        onChange={setBy}
        className="self-start"
      />
      {rows.length ? (
        <BarList
          items={rows.map((r) => ({
            id: r.id || "household",
            label: by === "kind" && r.id === "no_job" ? label(r.id) : `${label(r.id)} · ${plural(r.jobs, "job")}`,
            value: r.tokens,
            display: compact(r.tokens),
          }))}
        />
      ) : (
        <p className="text-sm text-muted-foreground">No counted runs {RANGE_WORDS[report.range].this}.</p>
      )}
    </div>
  );
}

/** Tokens per AI, as shares of one bar, with each AI's runs. */
function ByAi({ report }: { report: TokenReport }) {
  const agent = useApi<AgentInfo>("/agent");
  const providers = agent.data?.providers ?? [];
  const nameOf = (id: string) => providers.find((p) => p.id === id)?.name ?? id;
  // Color follows the AI's place in the provider list, not its rank here.
  const colorOf = (id: string) => {
    const i = providers.findIndex((p) => p.id === id);
    return SERIES[(i < 0 ? providers.length : i) % SERIES.length]!;
  };
  if (report.byProvider.length === 0) {
    return <p className="text-sm text-muted-foreground">No agent runs {RANGE_WORDS[report.range].this}.</p>;
  }
  return (
    <div className="flex flex-col gap-4">
      <SegmentedBar
        label="Tokens by AI; the counts are listed below."
        columns={1}
        parts={report.byProvider.map((p) => ({
          id: p.id,
          label: `${nameOf(p.id)} · ${plural(p.runs, "run")}`,
          value: p.tokens,
          display: compact(p.tokens),
          color: colorOf(p.id),
        }))}
      />
      <p className="text-sm text-muted-foreground">
        Runs on your own computer, or by an agent you run yourself, aren't counted here.
      </p>
    </div>
  );
}

/** The Activity page's token section: a range, four numbers, the line over time and two breakdowns. */
export function TokenUsage() {
  const [range, setRange] = useState<UsageRange>("week");
  const report = useApi<TokenReport>(`/usage?range=${range}&tz=${new Date().getTimezoneOffset()}`);
  return (
    <section aria-labelledby="tokens" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 id="tokens" className="text-lg font-semibold">
            Token use
          </h2>
          <p className="text-sm text-muted-foreground">
            What the agent's AI reported using, for each run the app started.
          </p>
        </div>
        <Segmented label="Time range" options={RANGES} value={range} onChange={setRange} />
      </div>
      {!report.data ? (
        <Loading error={report.error} />
      ) : (
        <>
          <Kpis report={report.data} />
          <div className="grid gap-4 lg:grid-cols-3">
            <Widget title="Tokens over time" className="lg:col-span-3">
              <Suspense fallback={<Loading />}>
                <UsageChart report={report.data} />
              </Suspense>
            </Widget>
            <Widget
              title="Where tokens go"
              description="Each run's tokens are split evenly over its jobs, so this is approximate."
              className="lg:col-span-2"
            >
              <Breakdown report={report.data} />
            </Widget>
            <Widget title="By AI" description="Tokens per AI that ran the agent.">
              <ByAi report={report.data} />
            </Widget>
          </div>
        </>
      )}
    </section>
  );
}
