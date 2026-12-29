import { useNavigate, useSearch } from "@tanstack/react-router";
import { ExternalLink } from "lucide-react";
import { type ListingDetail, type Task, useApi, useReveal } from "../lib/api";
import { settledSteps, useStages } from "../lib/autopilot";
import { laneOf } from "../lib/lanes";
import { useNames } from "../lib/people";
import { dateTime, humanize, methodLabel, shortDate } from "../lib/utils";
import { EmailThreadLink } from "./email-link";
import { Loading } from "./page";
import { TaskCard } from "./task-card";
import { Badge } from "./ui/badge";
import { Sheet } from "./ui/sheet";
import { Table, Td, Th } from "./ui/table";

/** Opens the drawer for a listing by putting its id in the page's search params. */
export function useOpenListing() {
  const navigate = useNavigate();
  return (id: string | undefined) =>
    navigate({ to: ".", search: (prev: Record<string, unknown>) => ({ ...prev, listing: id }) });
}

/** The listing drawer: URL, screenshots, matched fields, opt-out requests, confirmation numbers, history. */
export function ListingDrawer() {
  const { listing: id } = useSearch({ strict: false }) as { listing?: string };
  const open = useOpenListing();
  // Opening the drawer decrypts the URL, which is logged: once per opening.
  const detail = useReveal<ListingDetail>(id ? `/listings/${encodeURIComponent(id)}` : null);
  // Open steps come from the task list, so answering one here updates it at once.
  const tasks = useApi<Task[]>(id ? "/tasks?links=1" : null);
  const openTasks = (tasks.data ?? []).filter((t) => t.listingId === id);
  const { label } = useStages();
  const all = useApi<Task[]>(id ? "/tasks?all=1" : null);
  const settled = settledSteps(all.data ?? []).filter((t) => t.listingId === id);
  const { personName, broker } = useNames();
  const d = detail.data;
  const b = d ? broker(d.broker) : undefined;
  return (
    <Sheet
      open={Boolean(id)}
      onClose={() => open(undefined)}
      title={b?.name ?? d?.broker ?? "Listing"}
      description={d ? `${personName(d.personId)} · ${label[d.status]}` : undefined}
    >
      {!d ? (
        <Loading error={detail.error} />
      ) : (
        <div className="flex flex-col gap-6">
          <section aria-label="Listing" className="flex flex-col gap-2">
            <a
              href={d.url}
              target="_blank"
              rel="noreferrer noopener"
              className="inline-flex items-center gap-1 break-all text-primary underline"
            >
              {d.url}
              <ExternalLink className="size-4 shrink-0" aria-hidden />
              <span className="sr-only">(opens in a new tab)</span>
            </a>
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
              <dt className="text-muted-foreground">Status</dt>
              <dd>
                <Badge className={laneOf(d.status)?.color}>{label[d.status]}</Badge>
              </dd>
              <dt className="text-muted-foreground">Matched on</dt>
              <dd>{d.matched.length ? d.matched.map(humanize).join(", ") : "—"}</dd>
              <dt className="text-muted-foreground">Confidence</dt>
              <dd>{d.confidence == null ? "—" : `${d.confidence}%`}</dd>
              <dt className="text-muted-foreground">First seen</dt>
              <dd>{dateTime(d.firstSeen)}</dd>
              <dt className="text-muted-foreground">Last seen</dt>
              <dd>{dateTime(d.lastSeen)}</dd>
            </dl>
          </section>

          {d.evidence.length ? (
            <section className="flex flex-col gap-2">
              <h3 className="font-semibold">Screenshots</h3>
              {d.evidence.map((e) => (
                <figure key={e.owner} className="flex flex-col gap-1">
                  <a href={`/api/evidence/${e.owner}`} target="_blank" rel="noreferrer noopener">
                    <img
                      src={`/api/evidence/${e.owner}`}
                      alt={e.kind === "listing" ? "The listing as the agent saw it" : "The opt-out confirmation"}
                      className="max-h-80 w-full rounded-md border object-contain object-top"
                    />
                  </a>
                  <figcaption className="text-xs text-muted-foreground">
                    {e.kind === "listing" ? "Listing" : "Confirmation"}, {shortDate(e.at)}
                  </figcaption>
                </figure>
              ))}
            </section>
          ) : null}

          {openTasks.length ? (
            <section className="flex flex-col gap-2">
              <h3 className="font-semibold">Waiting on you</h3>
              {openTasks.map((t) => (
                <TaskCard key={t.id} task={t} />
              ))}
            </section>
          ) : null}

          {settled.length ? (
            <section className="flex flex-col gap-2">
              <h3 className="font-semibold">Settled without you</h3>
              <ul className="flex flex-col gap-2 text-sm">
                {settled.map((t) => (
                  <li key={t.id}>
                    {t.closedWhy} <span className="text-muted-foreground">{shortDate(t.doneAt)}</span>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          <section className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <h3 className="font-semibold">Opt-out requests</h3>
              <EmailThreadLink personId={d.personId} broker={d.broker} label="Emails with this site" />
            </div>
            {d.requests.length === 0 ? (
              <p className="text-sm text-muted-foreground">None yet.</p>
            ) : (
              <Table>
                <thead>
                  <tr>
                    <Th>Sent</Th>
                    <Th>How</Th>
                    <Th>Result</Th>
                    <Th>Confirmation</Th>
                    <Th>Outcome</Th>
                  </tr>
                </thead>
                <tbody>
                  {d.requests.map((r) => (
                    <tr key={r.id}>
                      <Td>{shortDate(r.submittedAt ?? r.issuedAt)}</Td>
                      <Td>{methodLabel(r.method)}</Td>
                      <Td>{r.result ? humanize(r.result) : "In progress"}</Td>
                      <Td className="font-mono text-xs">{r.confirmationRef ?? "—"}</Td>
                      <Td>
                        {r.outcome
                          ? `${humanize(r.outcome)} ${shortDate(r.outcomeAt)}`
                          : r.dueBy
                            ? `Check ${shortDate(r.dueBy)}`
                            : "—"}
                      </Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
          </section>

          <section className="flex flex-col gap-2">
            <h3 className="font-semibold">History</h3>
            {d.history.length === 0 ? <p className="text-sm text-muted-foreground">Nothing yet.</p> : null}
            <ol className="flex flex-col gap-1 text-sm">
              {d.history.map((h, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: history rows have no id of their own here
                <li key={i} className="flex gap-3">
                  <span className="w-36 shrink-0 text-muted-foreground">{dateTime(h.at)}</span>
                  <span>
                    {humanize(h.action.replace(/\./g, " "))} <span className="text-muted-foreground">by {h.actor}</span>
                  </span>
                </li>
              ))}
            </ol>
          </section>
        </div>
      )}
    </Sheet>
  );
}
