import { ShieldAlert, ShieldCheck } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { api, type Breach, type Person, useApi, useChange } from "../lib/api";
import { Button } from "./ui/button";
import { FormError } from "./ui/form";

type Status = {
  breachWatch: { configured: boolean; checking: boolean; lastRun: string | null; lastError: string | null };
};

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

/**
 * Settings > Breach watch, once a key is saved: when it last checked, a
 * Check now button, and every breach on record by person. Which address was
 * in a breach is never stored, so it isn't shown.
 */
export function BreachWatchFindings() {
  const uid = useId();
  const [following, setFollowing] = useState(false);
  // While a check runs, ask every few seconds; what it finds shows up below when it ends.
  const status = useApi<Status>("/status", { refetchInterval: following ? 3000 : undefined });
  const breaches = useApi<Breach[]>("/breaches", { refetchInterval: following ? 3000 : undefined });
  const people = useApi<Person[]>("/people");
  const check = useChange(() => api("/breaches/check", { method: "POST" }));
  const watch = status.data?.breachWatch;
  const checking = Boolean(watch?.checking) || check.isPending;
  useEffect(() => {
    if (watch?.checking) setFollowing(true);
    else if (following && !check.isPending) setFollowing(false);
  }, [watch?.checking, following, check.isPending]);
  if (!watch?.configured) return null;
  const names = new Map((people.data ?? []).map((p) => [p.id, p.displayName]));
  const byPerson = new Map<string, Breach[]>();
  for (const b of breaches.data ?? []) byPerson.set(b.personId, [...(byPerson.get(b.personId) ?? []), b]);
  return (
    <section className="flex flex-col gap-3" aria-labelledby={`${uid}-h`}>
      <h3 id={`${uid}-h`} className="font-medium">
        Found so far
      </h3>
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <span className="text-muted-foreground">
          {watch.lastRun ? `Last checked ${when(watch.lastRun)}.` : "Not checked yet."}
        </span>
        <Button
          size="sm"
          variant="outline"
          disabled={checking}
          onClick={() => check.mutate(undefined, { onSuccess: () => setFollowing(true) })}
        >
          {checking ? "Checking…" : "Check now"}
        </Button>
      </div>
      {checking ? (
        <p className="text-xs text-muted-foreground">
          Each address takes a few seconds; Have I Been Pwned asks for a pause between them.
        </p>
      ) : null}
      {watch.lastError && !checking ? (
        <p className="text-sm text-destructive" role="alert">
          The last check didn't finish: {watch.lastError}
        </p>
      ) : null}
      <FormError error={check.error} />
      {breaches.data && breaches.data.length === 0 ? (
        <p className="flex items-center gap-2 text-sm">
          <ShieldCheck aria-hidden className="size-4 text-lane-removed" /> No one's addresses are in a known breach.
        </p>
      ) : (
        [...byPerson].map(([personId, list]) => (
          <div key={personId} className="flex flex-col gap-1.5">
            <p className="flex items-center gap-2 text-sm font-medium">
              <ShieldAlert aria-hidden className="size-4 text-destructive" />
              {names.get(personId) ?? "Someone no longer listed"}: {list.length}{" "}
              {list.length === 1 ? "breach" : "breaches"}
            </p>
            <ul className="flex flex-col divide-y rounded-lg border text-sm">
              {list.map((b) => (
                <li key={b.name} className="flex flex-col gap-0.5 p-2.5">
                  <span>
                    <span className="font-medium">{b.title || b.name}</span>
                    {b.breachDate ? <span className="text-muted-foreground"> ({b.breachDate.slice(0, 4)})</span> : null}
                    {b.domain ? <span className="text-muted-foreground"> · {b.domain}</span> : null}
                  </span>
                  {b.dataClasses?.length ? (
                    <span className="text-xs text-muted-foreground">
                      Exposed: {b.dataClasses.join(", ").toLowerCase()}
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        ))
      )}
      {byPerson.size ? (
        <p className="text-xs text-muted-foreground">
          For each one: if that person still uses a password from that site, change it everywhere they used it, and turn
          on two-step sign-in.
        </p>
      ) : null}
    </section>
  );
}
