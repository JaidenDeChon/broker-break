import { Plus, Trash2 } from "lucide-react";
import { type FormEvent, useState } from "react";
import { Loading, Page } from "../components/page";
import { RedactedIdPanel } from "../components/redacted-id/redacted-id-panel";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card";
import { Checkbox, FormError, Input, Label, Select } from "../components/ui/form";
import {
  api,
  type IdentifierKind,
  type Jurisdiction,
  type Person,
  type PersonDetail,
  type Setting,
  useApi,
  useChange,
  useReveal,
} from "../lib/api";
import { humanize } from "../lib/utils";

const KINDS: { kind: IdentifierKind; label: string; placeholder: string }[] = [
  { kind: "name", label: "Full name", placeholder: "Jane Q. Doe" },
  { kind: "alias", label: "Other name", placeholder: "Jane Smith" },
  { kind: "city", label: "City", placeholder: "Tempe, AZ" },
  { kind: "address", label: "Street address", placeholder: "123 Main St, Tempe, AZ 85281" },
  { kind: "phone", label: "Phone", placeholder: "480-555-0100" },
  { kind: "email", label: "Email", placeholder: "jane@example.com" },
  { kind: "dob", label: "Date of birth", placeholder: "1980-04-12" },
  { kind: "relative", label: "Relative", placeholder: "John Doe" },
];
const kindLabel = (k: string) => KINDS.find((x) => x.kind === k)?.label ?? humanize(k);

function Usage({ level }: { level: string }) {
  return <Badge className="border-muted-foreground text-muted-foreground">Token usage: {level}</Badge>;
}

const SETTING_TEXT: Record<string, { title: string; help: string }> = {
  "frequency.known_listing_days": {
    title: "Check sites where someone is listed",
    help: "How often to look again at sites with an open listing, to see if an opt-out worked or it came back.",
  },
  "frequency.full_sweep_days": {
    title: "Search every site",
    help: "How often to search the whole catalog for new listings.",
  },
  "frequency.web_search_days": {
    title: "Search the web",
    help: "How often to search the open web for each person, to find sites the catalog doesn't cover.",
  },
  "frequency.new_broker_watch_days": {
    title: "Look for new data brokers",
    help: "How often to check a public list of brokers for sites the catalog is missing. One check for the whole household.",
  },
  "frequency.breach_check_days": {
    title: "Check for data breaches",
    help: "How often to check everyone's email addresses with Have I Been Pwned. Needs an HIBP key in secrets/hibp_key; no agent runs.",
  },
  "optout.send_id_without_asking": {
    title: "Send the redacted ID without asking",
    help: "A few sites want a photo of a driver's license or state ID, with the ID number, address and barcode covered, before they remove a listing. Off: you're asked each time. On: the redacted ID on file is sent when a site asks. Add one with a person's redacted ID button below.",
  },
  "agent.on_host": {
    title: "Run the agent on my computer",
    help: "For Claude: on, the app stops starting agent runs, and scripts/host-agent.sh runs Claude Code on your computer with your own login instead. Other AIs are picked under Settings > AI agent. See the guide.",
  },
};

const every = (days: number) =>
  days === 1
    ? "Every day"
    : days === 7
      ? "Every week"
      : days === 14
        ? "Every 2 weeks"
        : days === 30
          ? "Every month"
          : `Every ${days} days`;

function SettingRow({ s }: { s: Setting }) {
  const save = useChange((value: number | boolean) => api(`/settings/${s.key}`, { method: "PUT", body: { value } }));
  const text = SETTING_TEXT[s.key] ?? { title: s.key, help: "" };
  const id = `setting-${s.key}`;
  return (
    <div className="flex flex-col gap-2 border-b py-4 last:border-b-0">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Label htmlFor={id}>{text.title}</Label>
          <p id={`${id}-help`} className="text-sm text-muted-foreground">
            {text.help}
          </p>
          {"off" in s && s.off ? <p className="text-sm font-medium">{s.off}</p> : null}
        </div>
        {"choices" in s && s.choices ? (
          <div className="flex items-center gap-3">
            <Select
              id={id}
              aria-describedby={`${id}-help`}
              className="w-80"
              value={String(s.value)}
              disabled={save.isPending}
              onChange={(e) => save.mutate(Number(e.target.value))}
            >
              {s.choices.map((c) => (
                <option key={c.days} value={c.days}>
                  {every(c.days)} · token usage {c.tokenUsage}
                </option>
              ))}
            </Select>
            <Usage level={s.tokenUsage ?? "low"} />
          </div>
        ) : (
          <div className="flex items-center gap-2">
            <Checkbox
              id={id}
              aria-describedby={`${id}-help`}
              checked={Boolean(s.value)}
              disabled={save.isPending}
              onChange={(e) => save.mutate(e.target.checked)}
            />
            <Usage level="low" />
          </div>
        )}
      </div>
      <FormError error={save.error} />
    </div>
  );
}

function IdentifierInputs({
  rows,
  onChange,
}: {
  rows: { kind: IdentifierKind; value: string }[];
  onChange: (rows: { kind: IdentifierKind; value: string }[]) => void;
}) {
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="mb-1 text-sm font-medium">What to search for</legend>
      {rows.map((r, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: rows are edited in place and have no id yet
        <div key={i} className="flex gap-2">
          <Select
            aria-label="Kind"
            className="w-40"
            value={r.kind}
            onChange={(e) =>
              onChange(rows.map((x, j) => (j === i ? { ...x, kind: e.target.value as IdentifierKind } : x)))
            }
          >
            {KINDS.map((k) => (
              <option key={k.kind} value={k.kind}>
                {k.label}
              </option>
            ))}
          </Select>
          <Input
            aria-label={kindLabel(r.kind)}
            placeholder={KINDS.find((k) => k.kind === r.kind)?.placeholder}
            value={r.value}
            onChange={(e) => onChange(rows.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))}
          />
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Remove this row"
            onClick={() => onChange(rows.filter((_, j) => j !== i))}
          >
            <Trash2 aria-hidden />
          </Button>
        </div>
      ))}
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="self-start"
        onClick={() => onChange([...rows, { kind: "city", value: "" }])}
      >
        <Plus aria-hidden /> Add another
      </Button>
    </fieldset>
  );
}

const DEFAULT_STATE = "AZ";
const emptyRows = (): { kind: IdentifierKind; value: string }[] => [
  { kind: "name", value: "" },
  { kind: "city", value: "" },
];

function AddPerson({ jurisdictions }: { jurisdictions: Jurisdiction[] }) {
  const [name, setName] = useState("");
  const [state, setState] = useState(DEFAULT_STATE);
  const [consent, setConsent] = useState(false);
  const [optOutEmail, setOptOutEmail] = useState("");
  const [rows, setRows] = useState(emptyRows);
  const reset = () => {
    setName("");
    setState(DEFAULT_STATE);
    setConsent(false);
    setOptOutEmail("");
    setRows(emptyRows());
  };
  const add = useChange((body: unknown) => api("/people", { method: "POST", body }));
  // Once anything is filled in, the button reads as saving that work rather than starting a new person.
  const edited =
    name.trim() !== "" ||
    state !== DEFAULT_STATE ||
    consent ||
    optOutEmail.trim() !== "" ||
    rows.some((r) => r.value.trim() !== "");
  const submit = (e: FormEvent) => {
    e.preventDefault();
    add.mutate(
      {
        displayName: name,
        jurisdiction: state,
        consent,
        identifiers: rows.filter((r) => r.value.trim()),
        ...(optOutEmail.trim() ? { optOutEmail: optOutEmail.trim() } : {}),
      },
      { onSuccess: reset },
    );
  };
  return (
    <form onSubmit={submit} className="flex flex-col gap-4">
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="flex flex-col gap-1">
          <Label htmlFor="new-name">Name to show here</Label>
          <Input id="new-name" required value={name} onChange={(e) => setName(e.target.value)} placeholder="Jane" />
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor="new-state">Where they live</Label>
          <Select id="new-state" value={state} onChange={(e) => setState(e.target.value)} aria-describedby="state-help">
            {jurisdictions.map((j) => (
              <option key={j.code} value={j.code} disabled={!j.enabled}>
                {j.name}
                {j.enabled ? "" : " (not yet)"}
              </option>
            ))}
          </Select>
          <p id="state-help" className="text-xs text-muted-foreground">
            In a state with a privacy law, opt-outs cite it.
          </p>
        </div>
        <div className="flex flex-col gap-1 sm:col-span-2">
          <Label htmlFor="new-optout">Email for opt-out forms (optional)</Label>
          <Input
            id="new-optout"
            type="email"
            value={optOutEmail}
            onChange={(e) => setOptOutEmail(e.target.value)}
            placeholder="jane.optout@example.com"
            aria-describedby="optout-help"
          />
          <p id="optout-help" className="text-xs text-muted-foreground">
            A separate address keeps their real one off broker sites.
          </p>
        </div>
      </div>
      <IdentifierInputs rows={rows} onChange={setRows} />
      <div className="flex items-start gap-2">
        <Checkbox id="new-consent" checked={consent} onChange={(e) => setConsent(e.target.checked)} required />
        <Label htmlFor="new-consent" className="font-normal">
          They've said yes to having their details stored here and used to ask sites to remove them.
        </Label>
      </div>
      <FormError error={add.error} />
      <Button type="submit" className="self-start" disabled={add.isPending}>
        {edited ? "Save" : "Add person"}
      </Button>
    </form>
  );
}

function PersonRow({ p }: { p: Person }) {
  const [showDetails, setShowDetails] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [showId, setShowId] = useState(false);
  const [rows, setRows] = useState<{ kind: IdentifierKind; value: string }[]>([]);
  // Showing values decrypts them, which is logged, so it happens only on request.
  const detail = useReveal<PersonDetail>(showDetails ? `/people/${p.id}?reveal=1` : null);
  const edit = useChange((body: unknown) => api(`/people/${p.id}`, { method: "PATCH", body }));
  const remove = useChange(() => api(`/people/${p.id}`, { method: "DELETE" }));
  // The shown details are refetched after a change to them (a reveal isn't refetched on its own).
  const dropIdentifier = useChange(async (id: string) => {
    await api(`/people/${p.id}/identifiers/${id}`, { method: "DELETE" });
    await detail.refetch();
  });
  const addIdentifiers = useChange(async (list: { kind: IdentifierKind; value: string }[]) => {
    for (const i of list) await api(`/people/${p.id}/identifiers`, { method: "POST", body: i });
    await detail.refetch();
  });
  return (
    <li className="flex flex-col gap-3 border-b py-4 last:border-b-0">
      <div className="flex flex-wrap items-center gap-3">
        <h3 className="font-semibold">{p.displayName}</h3>
        <span className="text-sm text-muted-foreground">{p.jurisdiction}</span>
        {!p.active ? <Badge>Paused</Badge> : null}
        <span className="text-sm text-muted-foreground">
          {Object.entries(p.identifierCounts)
            .map(([k, n]) => `${n} ${kindLabel(k).toLowerCase()}`)
            .join(", ") || "Nothing to search for yet"}
        </span>
        <div className="ml-auto flex flex-wrap gap-2">
          <Button size="sm" variant="outline" onClick={() => setShowDetails(!showDetails)}>
            {showDetails ? "Hide details" : "Show details"}
          </Button>
          <Button size="sm" variant="outline" aria-expanded={showId} onClick={() => setShowId(!showId)}>
            {p.hasIdDocument ? "Redacted ID" : "Add redacted ID"}
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => edit.mutate({ active: !p.active })}
            disabled={edit.isPending}
          >
            {p.active ? "Pause" : "Resume"}
          </Button>
          <Button size="sm" variant="destructive" onClick={() => setConfirmRemove(true)}>
            Remove
          </Button>
        </div>
      </div>
      <FormError error={edit.error ?? remove.error ?? dropIdentifier.error ?? addIdentifiers.error} />
      {confirmRemove ? (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-3 rounded-md border border-destructive p-3 text-sm"
        >
          Remove {p.displayName}? This deletes everything stored about them, including screenshots. It can't be undone.
          <Button size="sm" variant="destructive" onClick={() => remove.mutate(undefined)} disabled={remove.isPending}>
            Yes, remove
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setConfirmRemove(false)}>
            Keep
          </Button>
        </div>
      ) : null}
      {showId ? (
        <div className="rounded-lg border p-3">
          <RedactedIdPanel person={p} />
        </div>
      ) : null}
      {showDetails && detail.data ? (
        <div className="flex flex-col gap-3">
          <ul className="flex flex-col gap-1 text-sm">
            {detail.data.identifiers.map((i) => (
              <li key={i.id} className="flex items-center gap-3">
                <span className="w-32 text-muted-foreground">{kindLabel(i.kind)}</span>
                <span>{"value" in i ? i.value : null}</span>
                {!i.current ? <Badge>Past</Badge> : null}
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={`Remove ${kindLabel(i.kind).toLowerCase()} ${"value" in i ? i.value : ""}`.trim()}
                  onClick={() => dropIdentifier.mutate(i.id)}
                >
                  <Trash2 aria-hidden />
                </Button>
              </li>
            ))}
          </ul>
          <IdentifierInputs rows={rows} onChange={setRows} />
          {rows.length ? (
            <Button
              size="sm"
              className="self-start"
              disabled={addIdentifiers.isPending}
              onClick={() =>
                addIdentifiers.mutate(
                  rows.filter((r) => r.value.trim()),
                  { onSuccess: () => setRows([]) },
                )
              }
            >
              Save new details
            </Button>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

export function CampaignPage() {
  const people = useApi<Person[]>("/people");
  const settings = useApi<Setting[]>("/settings");
  const jurisdictions = useApi<Jurisdiction[]>("/jurisdictions");
  return (
    <Page
      title="Campaign"
      intro="Who to protect, where they live, and how often to check. More frequent checks find things sooner and use more tokens."
    >
      <Card>
        <CardHeader>
          <CardTitle>How often to check</CardTitle>
          <CardDescription>These apply to everyone in the household.</CardDescription>
        </CardHeader>
        <CardContent>
          {settings.data ? (
            settings.data.map((s) => <SettingRow key={s.key} s={s} />)
          ) : (
            <Loading error={settings.error} />
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>People</CardTitle>
        </CardHeader>
        <CardContent>
          {!people.data ? (
            <Loading error={people.error} />
          ) : people.data.length === 0 ? (
            <p className="text-muted-foreground">Nobody yet.</p>
          ) : (
            <ul>
              {people.data.map((p) => (
                <PersonRow key={p.id} p={p} />
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Add someone</CardTitle>
          <CardDescription>
            Searching starts on the next check. Their details are encrypted on this computer.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {jurisdictions.data ? (
            <AddPerson jurisdictions={jurisdictions.data} />
          ) : (
            <Loading error={jurisdictions.error} />
          )}
        </CardContent>
      </Card>
    </Page>
  );
}
