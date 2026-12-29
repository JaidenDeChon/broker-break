import { Mail } from "lucide-react";
import { useState } from "react";
import { ListingDrawer, useOpenListing } from "../components/listing-drawer";
import { Loading, Page } from "../components/page";
import { PersonFilter, usePersonFilter } from "../components/person-filter";
import { TaskCard } from "../components/task-card";
import { Sheet } from "../components/ui/sheet";
import { type Task, useApi, useListings } from "../lib/api";
import { useAutopilot, useStages } from "../lib/autopilot";
import { useMailThreads } from "../lib/mail";
import { useNames } from "../lib/people";
import { cn, daysSince, shortDate } from "../lib/utils";

export function BoardPage() {
  const person = usePersonFilter();
  const listings = useListings(person);
  const open = useOpenListing();
  const { personName, broker } = useNames();
  const mail = useMailThreads();
  const { lanes } = useStages();
  const { on } = useAutopilot();
  // Sites that turned the agent away: no listing yet, only a person can look.
  const tasks = useApi<Task[]>(person ? `/tasks?links=1&person=${encodeURIComponent(person)}` : "/tasks?links=1");
  const searches = (tasks.data ?? []).filter((t) => t.kind === "search");
  const [openSearch, setOpenSearch] = useState<string>();
  const search = searches.find((t) => t.id === openSearch);
  // While it runs by itself nobody is asked to search, so the lane is there only for what was asked before.
  const byHand = !on || searches.length > 0;
  return (
    <Page
      title="Board"
      intro={`Every listing, by where its removal stands${byHand ? ", and the sites the agent couldn't search" : ""}. Open a card for the links, screenshots and history.`}
      actions={<PersonFilter />}
    >
      {!listings.data ? (
        <Loading error={listings.error} />
      ) : (
        <div className={cn("grid gap-4 md:grid-cols-3", byHand ? "xl:grid-cols-7" : "xl:grid-cols-6")}>
          {byHand ? (
            <section aria-labelledby="lane-search" className="flex min-w-0 flex-col gap-2">
              <h2
                id="lane-search"
                className="flex items-center justify-between border-b-2 border-lane-needs pb-1.5 text-sm font-semibold text-lane-needs"
              >
                Search by hand
                <span className="text-sm tabular-nums">{searches.length}</span>
              </h2>
              <ul className="flex flex-col gap-2">
                {searches.map((t) => (
                  <li key={t.id}>
                    <button
                      type="button"
                      onClick={() => setOpenSearch(t.id)}
                      className="flex w-full cursor-pointer flex-col gap-1 rounded-lg border border-l-4 border-l-lane-needs bg-card p-2.5 text-left text-sm shadow-xs transition-[box-shadow,transform] duration-200 ease-out hover:-translate-y-0.5 hover:shadow-md"
                    >
                      <span className="truncate font-medium">{broker(t.brokerSlug)?.domain ?? t.brokerSlug}</span>
                      <span className="text-muted-foreground">{personName(t.personId)}</span>
                      <span className="text-xs text-muted-foreground">
                        {t.blockedBy ? `Blocked by ${t.blockedBy.who}` : "Blocked the agent"} · {daysSince(t.createdAt)}{" "}
                        days here
                      </span>
                    </button>
                  </li>
                ))}
                {searches.length === 0 ? <li className="text-sm text-muted-foreground">None</li> : null}
              </ul>
            </section>
          ) : null}
          {lanes.map((lane) => {
            const cards = listings.data.filter((l) => (lane.statuses as readonly string[]).includes(l.status));
            return (
              <section key={lane.id} aria-labelledby={`lane-${lane.id}`} className="flex min-w-0 flex-col gap-2">
                <h2
                  id={`lane-${lane.id}`}
                  className={cn(
                    "flex items-center justify-between border-b-2 pb-1.5 text-sm font-semibold",
                    lane.color,
                  )}
                >
                  {lane.title}
                  <span className="text-sm tabular-nums">{cards.length}</span>
                </h2>
                <ul className="flex flex-col gap-2">
                  {cards.map((l) => (
                    <li key={l.id}>
                      <button
                        type="button"
                        onClick={() => open(l.id)}
                        className={cn(
                          "flex w-full cursor-pointer flex-col gap-1 rounded-lg border border-l-4 bg-card p-2.5 text-left text-sm shadow-xs transition-[box-shadow,transform] duration-200 ease-out hover:-translate-y-0.5 hover:shadow-md",
                          lane.accent,
                        )}
                      >
                        <span className="flex items-center gap-1.5">
                          <span className="truncate font-medium">{broker(l.broker)?.domain ?? l.broker}</span>
                          {mail.has(l.personId, l.broker) ? (
                            <Mail aria-label="Has emails" className="ml-auto size-3.5 shrink-0 text-muted-foreground" />
                          ) : null}
                        </span>
                        <span className="text-muted-foreground">{personName(l.personId)}</span>
                        <span className="text-xs text-muted-foreground">
                          Found {shortDate(l.firstSeen)} · {daysSince(l.statusChangedAt)} days here
                        </span>
                      </button>
                    </li>
                  ))}
                  {cards.length === 0 ? <li className="text-sm text-muted-foreground">None</li> : null}
                </ul>
              </section>
            );
          })}
        </div>
      )}
      <ListingDrawer />
      <Sheet
        open={Boolean(search)}
        onClose={() => setOpenSearch(undefined)}
        title={`Search ${broker(search?.brokerSlug ?? null)?.name ?? search?.brokerSlug ?? ""}`}
        description="This site turned the agent away. Look for yourself and save what's this person."
      >
        {search ? <TaskCard task={search} /> : null}
      </Sheet>
    </Page>
  );
}
