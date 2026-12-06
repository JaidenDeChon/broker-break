import { ListingDrawer, useOpenListing } from "../components/listing-drawer";
import { Loading, Page } from "../components/page";
import { PersonFilter, usePersonFilter } from "../components/person-filter";
import { useListings } from "../lib/api";
import { LANES } from "../lib/lanes";
import { useNames } from "../lib/people";
import { cn, daysSince, shortDate } from "../lib/utils";

export function BoardPage() {
  const person = usePersonFilter();
  const listings = useListings(person);
  const open = useOpenListing();
  const { personName, broker } = useNames();
  return (
    <Page
      title="Board"
      intro="Every listing, by where its removal stands. Open a card for the link, screenshots and history."
      actions={<PersonFilter />}
    >
      {!listings.data ? (
        <Loading error={listings.error} />
      ) : (
        <div className="grid gap-4 md:grid-cols-3 xl:grid-cols-6">
          {LANES.map((lane) => {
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
                        <span className="truncate font-medium">{broker(l.broker)?.domain ?? l.broker}</span>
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
    </Page>
  );
}
