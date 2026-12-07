import { useState } from "react";
import { Loading, Page } from "../components/page";
import { TokenUsage } from "../components/token-usage";
import { Badge } from "../components/ui/badge";
import { Label, Select } from "../components/ui/form";
import { Table, Td, Th } from "../components/ui/table";
import { type ActivityEvent, useApi } from "../lib/api";
import { dateTime, humanize } from "../lib/utils";

/** Actors that are a person; every other actor is an agent or the app itself. */
const PEOPLE = new Set(["cli", "dashboard", "discord", "sms"]);

/** Details are counts and ids, never personal values; show them as short key: value pairs. */
function Details({ e }: { e: ActivityEvent }) {
  const entries = Object.entries(e.details ?? {}).filter(([, v]) => v !== null && typeof v !== "object");
  if (entries.length === 0) return null;
  return (
    <span className="text-muted-foreground">
      {entries.map(([k, v]) => `${humanize(k).toLowerCase()}: ${v}`).join(" · ")}
    </span>
  );
}

export function ActivityPage() {
  const [actor, setActor] = useState("");
  const events = useApi<ActivityEvent[]>(`/activity?limit=500${actor ? `&actor=${encodeURIComponent(actor)}` : ""}`);
  const all = useApi<ActivityEvent[]>("/activity?limit=500");
  const actors = [...new Set((all.data ?? []).map((e) => e.actor))].sort();
  const runs = (all.data ?? []).filter((e) => e.action === "scheduler.tick").slice(0, 5);
  return (
    <Page
      title="Activity"
      intro="What the agents, the scheduler and people did, from the audit log. It records what was read and changed, never the personal details themselves."
    >
      <TokenUsage />
      {runs.length ? (
        <section aria-labelledby="runs" className="flex flex-col gap-2">
          <h2 id="runs" className="text-lg font-semibold">
            Recent checks
          </h2>
          <ul className="flex flex-col gap-1 text-sm">
            {runs.map((r) => (
              <li key={r.id} className="flex flex-wrap gap-3">
                <span className="w-44">{dateTime(r.at)}</span>
                <span>
                  {String(r.details?.due ?? 0)} jobs due ·{" "}
                  {r.details?.ranAgent ? "agent ran" : r.details?.agentError ? "agent couldn't start" : "no agent run"}
                  {r.details?.error ? " · something failed (see the container log)" : ""}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <div className="flex items-center gap-2">
        <Label htmlFor="actor">Who</Label>
        <Select id="actor" className="w-56" value={actor} onChange={(e) => setActor(e.target.value)}>
          <option value="">Everyone</option>
          {actors.map((a) => (
            <option key={a} value={a}>
              {a}
            </option>
          ))}
        </Select>
      </div>
      {!events.data ? (
        <Loading error={events.error} />
      ) : (
        <Table>
          <thead>
            <tr>
              <Th>When</Th>
              <Th>Who</Th>
              <Th>What</Th>
            </tr>
          </thead>
          <tbody>
            {events.data.map((e) => (
              <tr key={e.id}>
                <Td className="whitespace-nowrap">{dateTime(e.at)}</Td>
                <Td>
                  <Badge className={PEOPLE.has(e.actor) ? "" : "border-lane-submitted text-lane-submitted"}>
                    {e.actor}
                  </Badge>
                </Td>
                <Td>
                  <div className="flex flex-col">
                    <span>{humanize(e.action.replace(/\./g, " "))}</span>
                    <Details e={e} />
                  </div>
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </Page>
  );
}
