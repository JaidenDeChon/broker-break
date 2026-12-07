import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { ArrowLeft, Columns3, FileText, List, ShieldCheck, Trash2 } from "lucide-react";
import { type FormEvent, useState } from "react";
import { PersonInbox } from "../components/integrations";
import { Loading, Page } from "../components/page";
import { IdentifierInputs, kindLabel, SettingRow } from "../components/people-forms";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card";
import { FormError, Input, Label, Select } from "../components/ui/form";
import {
  api,
  type IdentifierKind,
  type Jurisdiction,
  type Person,
  type PersonCard,
  type PersonDetail,
  type Setting,
  useApi,
  useChange,
  useReveal,
} from "../lib/api";

/** Name and state. */
function Basics({ p, jurisdictions }: { p: Person; jurisdictions: Jurisdiction[] }) {
  const [name, setName] = useState(p.displayName);
  const [state, setState] = useState(p.jurisdiction);
  const save = useChange(() =>
    api(`/people/${p.id}`, { method: "PATCH", body: { displayName: name.trim(), jurisdiction: state } }),
  );
  const changed = name.trim() !== p.displayName || state !== p.jurisdiction;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    save.mutate(undefined);
  };
  return (
    <form onSubmit={submit} className="flex flex-col gap-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1">
          <Label htmlFor="person-name">Name to show here</Label>
          <Input id="person-name" required value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor="person-state">Where they live</Label>
          <Select id="person-state" value={state} onChange={(e) => setState(e.target.value)}>
            {jurisdictions.map((j) => (
              <option key={j.code} value={j.code} disabled={!j.enabled}>
                {j.name}
              </option>
            ))}
          </Select>
          <span className="text-xs text-muted-foreground">In a state with a privacy law, opt-outs cite it.</span>
        </div>
      </div>
      <Button type="submit" size="sm" className="self-start" disabled={!changed || save.isPending}>
        Save
      </Button>
      <FormError error={save.error} />
    </form>
  );
}

/** What to search for. Values are shown only on request: decrypting them is logged. */
function Identifiers({ p }: { p: Person }) {
  const [show, setShow] = useState(false);
  const [rows, setRows] = useState<{ kind: IdentifierKind; value: string }[]>([]);
  const detail = useReveal<PersonDetail>(show ? `/people/${p.id}?reveal=1` : null);
  // The shown details are refetched after a change to them (a reveal isn't refetched on its own).
  const drop = useChange(async (id: string) => {
    await api(`/people/${p.id}/identifiers/${id}`, { method: "DELETE" });
    await detail.refetch();
  });
  const add = useChange(async (list: { kind: IdentifierKind; value: string }[]) => {
    for (const i of list) await api(`/people/${p.id}/identifiers`, { method: "POST", body: i });
    if (show) await detail.refetch();
  });
  const counts = Object.entries(p.identifierCounts)
    .map(([k, n]) => `${n} ${kindLabel(k).toLowerCase()}`)
    .join(", ");
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <span className="text-muted-foreground">{counts || "Nothing to search for yet."}</span>
        <Button size="sm" variant="outline" onClick={() => setShow(!show)}>
          {show ? "Hide details" : "Show details"}
        </Button>
      </div>
      {show && !detail.data ? <Loading error={detail.error} /> : null}
      {show && detail.data ? (
        <ul className="flex flex-col gap-1 text-sm">
          {detail.data.identifiers.map((i) => (
            <li key={i.id} className="flex items-center gap-3">
              <span className="w-32 text-muted-foreground">{kindLabel(i.kind)}</span>
              <span>{i.value}</span>
              {!i.current ? <Badge>Past</Badge> : null}
              <Button
                size="sm"
                variant="ghost"
                aria-label={`Remove ${kindLabel(i.kind).toLowerCase()} ${i.value ?? ""}`.trim()}
                onClick={() => drop.mutate(i.id)}
              >
                <Trash2 aria-hidden />
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      <IdentifierInputs rows={rows} onChange={setRows} legend="Add more" />
      {rows.length ? (
        <Button
          size="sm"
          className="self-start"
          disabled={add.isPending}
          onClick={() =>
            add.mutate(
              rows.filter((r) => r.value.trim()),
              { onSuccess: () => setRows([]) },
            )
          }
        >
          Save new details
        </Button>
      ) : null}
      <FormError error={drop.error ?? add.error} />
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: number; tone?: string }) {
  return (
    <div className="flex flex-col rounded-xl border bg-card p-4 shadow-xs">
      <span className={`text-2xl font-semibold tabular-nums ${tone ?? ""}`}>{value}</span>
      <span className="text-xs text-muted-foreground">{label}</span>
    </div>
  );
}

export function PersonPage() {
  const { personId } = useParams({ from: "/people/$personId" });
  const people = useApi<Person[]>("/people");
  const cards = useApi<PersonCard[]>("/overview");
  const jurisdictions = useApi<Jurisdiction[]>("/jurisdictions");
  const settings = useApi<Setting[]>(`/settings?person=${encodeURIComponent(personId)}`);
  const navigate = useNavigate();
  const [confirmRemove, setConfirmRemove] = useState(false);
  const pause = useChange((active: boolean) => api(`/people/${personId}`, { method: "PATCH", body: { active } }));
  const remove = useChange(() => api(`/people/${personId}`, { method: "DELETE" }));
  const p = people.data?.find((x) => x.id === personId);
  const card = cards.data?.find((c) => c.id === personId);

  if (!people.data) return <Page title="Person">{<Loading error={people.error} />}</Page>;
  if (!p) {
    return (
      <Page title="Not found">
        <p>
          Nobody here with that id.{" "}
          <Link to="/people" className="text-primary underline">
            Back to People and Campaigns
          </Link>
        </p>
      </Page>
    );
  }
  const search = { person: p.id };
  return (
    <Page
      title={p.displayName}
      intro={
        <span className="flex flex-wrap items-center gap-2">
          <Link to="/people" className="inline-flex items-center gap-1 text-primary hover:underline">
            <ArrowLeft aria-hidden className="size-4" /> People and Campaigns
          </Link>
          <span aria-hidden>·</span>
          {jurisdictions.data?.find((j) => j.code === p.jurisdiction)?.name ?? p.jurisdiction}
          {!p.active ? <Badge>Paused</Badge> : null}
        </span>
      }
      actions={
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" onClick={() => pause.mutate(!p.active)} disabled={pause.isPending}>
            {p.active ? "Pause their campaign" : "Resume their campaign"}
          </Button>
          <Button variant="destructive" onClick={() => setConfirmRemove(true)}>
            Remove
          </Button>
        </div>
      }
    >
      <FormError error={pause.error ?? remove.error} />
      {confirmRemove ? (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-3 rounded-md border border-destructive p-3 text-sm"
        >
          Remove {p.displayName}? This deletes everything stored about them, including screenshots. It can't be undone.
          <Button
            size="sm"
            variant="destructive"
            disabled={remove.isPending}
            onClick={() => remove.mutate(undefined, { onSuccess: () => navigate({ to: "/people" }) })}
          >
            Yes, remove
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setConfirmRemove(false)}>
            Keep
          </Button>
        </div>
      ) : null}

      {card ? (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Stat label="Open listings" value={card.openListings} />
          <Stat label="Removed this month" value={card.removedThisMonth} tone="text-lane-removed" />
          <Stat label="Removed in all" value={card.removedTotal} />
          <Stat label="Waiting on you" value={card.waitingOnYou} tone={card.waitingOnYou ? "text-lane-needs" : ""} />
        </div>
      ) : null}
      <nav aria-label={`${p.displayName}'s pages`} className="flex flex-wrap gap-2">
        {(
          [
            ["/board", "Board", Columns3],
            ["/listings", "Listings", List],
            ["/freeze", "Credit freeze", ShieldCheck],
            ["/report", "Report", FileText],
          ] as const
        ).map(([to, label, Icon]) => (
          <Button key={to} asChild variant="outline" size="sm">
            <Link to={to} search={search}>
              <Icon aria-hidden /> {label}
            </Link>
          </Button>
        ))}
      </nav>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Who they are</CardTitle>
          </CardHeader>
          <CardContent>
            {jurisdictions.data ? (
              <Basics key={`${p.displayName}|${p.jurisdiction}`} p={p} jurisdictions={jurisdictions.data} />
            ) : (
              <Loading error={jurisdictions.error} />
            )}
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>What to search for</CardTitle>
            <CardDescription>Names, places and contact details the agent looks for on broker sites.</CardDescription>
          </CardHeader>
          <CardContent>
            <Identifiers p={p} />
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Opt-out email and inbox</CardTitle>
          <CardDescription>
            The address opt-out forms get, and the inbox their confirmation emails land in.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <PersonInbox person={p} />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{p.displayName}'s campaign</CardTitle>
          <CardDescription>
            How often to check for {p.displayName}. Each follows the household's setting until you change it here.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {settings.data ? (
            settings.data.map((s) => <SettingRow key={s.key} s={s} person={p.id} />)
          ) : (
            <Loading error={settings.error} />
          )}
        </CardContent>
      </Card>
    </Page>
  );
}
