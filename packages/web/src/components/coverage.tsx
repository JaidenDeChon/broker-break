import { useId, useState } from "react";
import { type Coverage, type CoverageRow, type Person, useApi } from "../lib/api";
import { Loading } from "./page";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "./ui/card";
import { Label, Select } from "./ui/form";

/** How many sites and companies Broker Break covers in a state. Starts at the household's own. */
export function CoverageCard() {
  const uid = useId();
  const people = useApi<Person[]>("/people");
  const states = useApi<CoverageRow[]>("/coverage");
  const [picked, setPicked] = useState("");
  const state = picked || people.data?.[0]?.jurisdiction || states.data?.[0]?.state;
  const one = useApi<Coverage>(state ? `/coverage/${encodeURIComponent(state)}` : null);
  const c = one.data;
  if (!states.data) return <Loading error={states.error} />;
  return (
    <Card>
      <CardHeader className="flex-row flex-wrap items-start justify-between gap-3">
        <div>
          <CardTitle>What's covered in {c?.name ?? "each state"}</CardTitle>
          <CardDescription>
            Sites agents search, the companies behind them, and companies that get a letter.
          </CardDescription>
        </div>
        <div className="flex items-center gap-2">
          <Label htmlFor={`${uid}-state`}>State</Label>
          <Select id={`${uid}-state`} className="w-48" value={state} onChange={(e) => setPicked(e.target.value)}>
            {states.data.map((s) => (
              <option key={s.state} value={s.state}>
                {s.name}
              </option>
            ))}
          </Select>
        </div>
      </CardHeader>
      {c ? (
        <CardContent className="flex flex-col gap-4 text-sm">
          <dl className="grid gap-4 sm:grid-cols-3">
            {(
              [
                [
                  "Sites searched",
                  c.brokers.count,
                  c.stateSpecific ? `${c.stateSpecific} only for some states` : "All cover the whole country",
                ],
                ["Companies behind them", c.companies.count, "Some run several sites"],
                ["More companies asked", c.letters, "By letter or form, once it's switched on"],
              ] as const
            ).map(([label, n, note]) => (
              <div key={label} className="rounded-lg border p-3">
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="text-2xl font-semibold tabular-nums">{n}</dd>
                <dd className="text-xs text-muted-foreground">{note}</dd>
              </div>
            ))}
          </dl>
          <details>
            <summary className="cursor-pointer font-medium">The {c.brokers.count} sites</summary>
            <p className="mt-2 text-muted-foreground">{c.brokers.names.join(", ")}</p>
          </details>
        </CardContent>
      ) : (
        <CardContent>
          <Loading error={one.error ?? people.error} />
        </CardContent>
      )}
    </Card>
  );
}
