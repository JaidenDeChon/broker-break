import { Link } from "@tanstack/react-router";
import { Play } from "lucide-react";
import { lazy, Suspense } from "react";
import { ListingDrawer, useOpenListing } from "../components/listing-drawer";
import { Loading, Page } from "../components/page";
import { TaskCard } from "../components/task-card";
import { Button } from "../components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "../components/ui/card";
import { FormError } from "../components/ui/form";
import { api, type PersonCard, type Task, useApi, useChange } from "../lib/api";

// Recharts is most of the bundle's weight; it loads after the rest of the page.
const TrendChart = lazy(() => import("../components/trend-chart").then((m) => ({ default: m.TrendChart })));

function Stat({ label, value, tone }: { label: string; value: number; tone?: string }) {
  return (
    <div className="flex flex-col">
      <span className={`text-2xl font-semibold tabular-nums ${tone ?? ""}`}>{value}</span>
      <span className="text-xs text-muted-foreground">{label}</span>
    </div>
  );
}

export function OverviewPage() {
  const cards = useApi<PersonCard[]>("/overview");
  const tasks = useApi<Task[]>("/tasks");
  const openListing = useOpenListing();
  const run = useChange(() => api<{ started: boolean; reason?: string }>("/scheduler/run", { method: "POST" }));
  return (
    <Page
      title="Overview"
      intro="Where each person stands, and anything that needs you."
      actions={
        <div className="flex flex-col items-end gap-1">
          <Button variant="outline" onClick={() => run.mutate(undefined)} disabled={run.isPending}>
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
        </div>
      }
    >
      {!cards.data ? (
        <Loading error={cards.error} />
      ) : cards.data.length === 0 ? (
        <Card>
          <CardContent className="pt-4">
            Nobody is being protected yet.{" "}
            <Link to="/campaign" className="text-primary underline">
              Add someone on the Campaign page
            </Link>
            .
          </CardContent>
        </Card>
      ) : (
        <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {cards.data.map((p) => (
            <li key={p.id}>
              <Card className={p.active ? "" : "opacity-70"}>
                <CardHeader>
                  <CardTitle>
                    <Link to="/board" search={{ person: p.id }} className="hover:underline">
                      {p.displayName}
                    </Link>
                  </CardTitle>
                  {!p.active ? <p className="text-xs text-muted-foreground">Paused</p> : null}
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
        <h2 id="waiting" className="text-lg font-semibold">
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

      <Card>
        <CardHeader>
          <CardTitle>Exposure over time</CardTitle>
        </CardHeader>
        <CardContent>
          <Suspense fallback={<Loading />}>
            <TrendChart />
          </Suspense>
        </CardContent>
      </Card>
      <ListingDrawer />
    </Page>
  );
}
