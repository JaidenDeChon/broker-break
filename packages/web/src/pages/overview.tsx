import { Link } from "@tanstack/react-router";
import { BellRing, Clock3, Play, ShieldCheck, TriangleAlert, UserPlus, Wand2 } from "lucide-react";
import { lazy, Suspense } from "react";
import { ListingDrawer, useOpenListing } from "../components/listing-drawer";
import { Loading, Page } from "../components/page";
import { TaskCard } from "../components/task-card";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "../components/ui/card";
import { FormError } from "../components/ui/form";
import { AgentHealth, KpiTile, Pipeline, Rechecks, TopBrokers, Widget } from "../components/widgets";
import { api, type PersonCard, type Stats, type Status, type Task, type Trend, useApi, useChange } from "../lib/api";
import { useNames } from "../lib/people";
import { useSetupWizard } from "../lib/setup";

// Recharts is most of the bundle's weight; it loads after the rest of the page.
const TrendChart = lazy(() => import("../components/charts").then((m) => ({ default: m.TrendChart })));
const WeeklyChart = lazy(() => import("../components/charts").then((m) => ({ default: m.WeeklyChart })));

/** The household's headline numbers. The exposure tile's sparkline is everyone's open listings per day. */
function Kpis({ stats }: { stats: Stats }) {
  const trend = useApi<Trend>("/trend?days=90");
  const spark = trend.data?.points.map((pt) => trend.data.people.reduce((n, p) => n + Number(pt[p.id] ?? 0), 0));
  // Both ends from the same series, so the change can't mix two calculations.
  const change = spark && spark.length > 30 ? spark.at(-1)! - spark.at(-31)! : null;
  return (
    <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
      <KpiTile
        label="Still exposed"
        icon={TriangleAlert}
        value={stats.open}
        spark={spark}
        sub={
          change === null
            ? "Open listings across the household"
            : change === 0
              ? "No change in 30 days"
              : `${change < 0 ? "Down" : "Up"} ${Math.abs(change)} in 30 days`
        }
      />
      <KpiTile
        label="Removed"
        icon={ShieldCheck}
        value={stats.removed}
        sub={
          stats.removalRate === null
            ? "Nothing found yet"
            : `${Math.round(stats.removalRate * 100)}% of everything found is gone`
        }
      />
      <KpiTile
        label="Time to removal"
        icon={Clock3}
        value={stats.medianDaysToRemoval === null ? "—" : `${stats.medianDaysToRemoval}d`}
        sub="Median, from opt-out sent to gone"
      />
      <KpiTile
        label="Waiting on you"
        icon={BellRing}
        value={stats.waitingOnYou}
        sub={stats.waitingOnYou ? "Steps only you can do" : "You're all caught up"}
        href="#waiting"
      />
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: number; tone?: string }) {
  return (
    <div className="flex flex-col">
      <span className={`text-2xl font-semibold tabular-nums ${tone ?? ""}`}>{value}</span>
      <span className="text-xs text-muted-foreground">{label}</span>
    </div>
  );
}

/** Which AI does the work, and whether it's ready: a link to where it's chosen. */
function AgentChip() {
  const status = useApi<Status>("/status");
  const agent = status.data?.agent;
  if (!agent) return null;
  return (
    <Link
      to="/settings"
      className="text-xs text-muted-foreground hover:underline"
      title={`Sees job details: ${agent.sees}`}
    >
      Agent: {agent.name}
      {agent.model ? ` · ${agent.model}` : ""}
      {agent.problem ? <span className="text-destructive"> · not ready</span> : null}
    </Link>
  );
}

/** Before anyone is added: nothing to show yet, so only the way in. */
function EmptyOverview() {
  const wizard = useSetupWizard();
  return (
    <Page title="Overview">
      <div
        role="status"
        className="flex flex-wrap items-center gap-3 rounded-xl border border-primary/40 bg-primary-soft p-4 text-sm"
      >
        <UserPlus aria-hidden className="size-5 shrink-0 text-primary" />
        <span className="flex-1">
          <span className="font-semibold">No one is being protected yet.</span> Add the first person to start searching.
        </span>
        <Button asChild size="sm" variant="outline">
          <Link to="/people" hash="add">
            Add someone
          </Link>
        </Button>
      </div>
      <section className="flex flex-1 flex-col items-center justify-center gap-4 rounded-2xl border border-dashed px-6 py-20 text-center">
        <span className="flex size-14 items-center justify-center rounded-2xl bg-brand text-primary-foreground shadow-md">
          <Wand2 aria-hidden className="size-7" />
        </span>
        <h2 className="text-2xl font-semibold tracking-tight">Let's get you set up</h2>
        <p className="max-w-md text-muted-foreground">
          A few short steps: pick the AI that does the work, add the people you're protecting, and choose how you'd like
          to hear about steps that need you. Charts and progress show up here once searching starts.
        </p>
        <Button size="default" onClick={() => wizard.open()}>
          <Wand2 aria-hidden /> Start setup
        </Button>
      </section>
    </Page>
  );
}

export function OverviewPage() {
  const cards = useApi<PersonCard[]>("/overview");
  if (cards.data?.length === 0) return <EmptyOverview />;
  return <HouseholdOverview cards={cards} />;
}

function HouseholdOverview({ cards }: { cards: ReturnType<typeof useApi<PersonCard[]>> }) {
  const tasks = useApi<Task[]>("/tasks");
  const stats = useApi<Stats>("/stats");
  const { personName } = useNames();
  const openListing = useOpenListing();
  const run = useChange(() => api<{ started: boolean; reason?: string }>("/scheduler/run", { method: "POST" }));
  return (
    <Page
      title="Overview"
      intro="Where each person stands, and anything that needs you."
      actions={
        <div className="flex flex-col items-end gap-1">
          <Button onClick={() => run.mutate(undefined)} disabled={run.isPending}>
            <Play aria-hidden /> Check now
          </Button>
          <span className="text-xs text-muted-foreground" aria-live="polite">
            {run.data
              ? run.data.started
                ? "Started. Results show up as they come in."
                : "A check is already running."
              : null}
          </span>
          <FormError error={run.error} />
          <AgentChip />
        </div>
      }
    >
      {!stats.data ? (
        <Loading error={stats.error} />
      ) : (
        <>
          <Kpis stats={stats.data} />
          <div className="grid gap-4 lg:grid-cols-3">
            <Widget title="Exposure over time" className="lg:col-span-2">
              <Suspense fallback={<Loading />}>
                <TrendChart />
              </Suspense>
            </Widget>
            <Widget title="Coming up" description="Opt-outs sent and waiting to be rechecked.">
              <Rechecks rechecks={stats.data.rechecks} personName={personName} />
            </Widget>
            <Widget
              title="Weekly progress"
              description="New listings found and removals confirmed."
              className="lg:col-span-2"
            >
              <Suspense fallback={<Loading />}>
                <WeeklyChart weeks={stats.data.weeks} />
              </Suspense>
            </Widget>
            <Widget title="Most exposed on" description="Sites with the most open listings.">
              <TopBrokers brokers={stats.data.topBrokers} />
            </Widget>
            <Widget title="Where things stand" description="Every listing, by stage on the board.">
              <Pipeline stats={stats.data} />
            </Widget>
            <Widget
              title="Agent health"
              description="How searches went over the last 30 days."
              className="lg:col-span-2"
            >
              <AgentHealth scans={stats.data.scanResults} coverage={stats.data.coverage} />
            </Widget>
          </div>
        </>
      )}

      <h2 className="text-lg font-semibold">People</h2>
      {!cards.data ? (
        <Loading error={cards.error} />
      ) : (
        <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {cards.data.map((p) => (
            <li key={p.id}>
              <Card>
                <CardHeader>
                  <CardTitle>
                    <Link to="/people/$personId" params={{ personId: p.id }} className="hover:underline">
                      {p.displayName}
                    </Link>
                  </CardTitle>
                  {!p.active ? <Badge className="self-start">Paused</Badge> : null}
                </CardHeader>
                <CardContent className="grid grid-cols-2 gap-3">
                  <Stat label="Open listings" value={p.openListings} />
                  <Stat label="Removed this month" value={p.removedThisMonth} tone="text-lane-removed" />
                  <Stat label="Removed in all" value={p.removedTotal} />
                  <Stat label="Waiting on you" value={p.waitingOnYou} tone={p.waitingOnYou ? "text-lane-needs" : ""} />
                </CardContent>
              </Card>
            </li>
          ))}
        </ul>
      )}

      <section aria-labelledby="waiting" className="flex flex-col gap-3">
        <h2 id="waiting" className="scroll-mt-8 text-lg font-semibold">
          Waiting on you
        </h2>
        {!tasks.data ? (
          <Loading error={tasks.error} />
        ) : tasks.data.length === 0 ? (
          <p className="text-muted-foreground">Nothing right now.</p>
        ) : (
          <div className="grid gap-3 lg:grid-cols-2">
            {tasks.data.map((t) => (
              <TaskCard key={t.id} task={t} onOpenListing={openListing} />
            ))}
          </div>
        )}
      </section>

      <ListingDrawer />
    </Page>
  );
}
