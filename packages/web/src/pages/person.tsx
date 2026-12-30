import { Link, useNavigate, useParams } from "@tanstack/react-router";
import {
  ArrowLeft,
  CheckCircle2,
  ChevronRight,
  Circle,
  Columns3,
  FileText,
  List,
  ListChecks,
  type LucideIcon,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { type FormEvent, type ReactNode, useState } from "react";
import { PersonInbox } from "../components/integrations";
import { ListingDrawer, useOpenListing } from "../components/listing-drawer";
import { Loading, Page } from "../components/page";
import { filledRows, IdentifierInputs, identifierSummary, kindLabel, SettingRow } from "../components/people-forms";
import { RedactedIdPanel } from "../components/redacted-id/redacted-id-panel";
import { SearchLeftoversPanel } from "../components/search-leftovers";
import { TaskCard } from "../components/task-card";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card";
import { FormError, Input, Label, Select, useFieldError } from "../components/ui/form";
import { Ring, SegmentedBar } from "../components/widgets";
import {
  ApiError,
  api,
  type IdentifierKind,
  type Jurisdiction,
  type Listing,
  type ListingStatus,
  type Person,
  type PersonDetail,
  type Setting,
  type Task,
  useApi,
  useChange,
  useListings,
  useReveal,
  withField,
} from "../lib/api";
import { splitSettings, useAutopilot, useStages } from "../lib/autopilot";
import { LANES } from "../lib/lanes";
import { useNames } from "../lib/people";
import { cn, shortDate } from "../lib/utils";

/** Name and state. */
function Basics({ p, jurisdictions }: { p: Person; jurisdictions: Jurisdiction[] }) {
  const [name, setName] = useState(p.displayName);
  const [state, setState] = useState(p.jurisdiction);
  const save = useChange(() =>
    api(`/people/${p.id}`, { method: "PATCH", body: { displayName: name.trim(), jurisdiction: state } }),
  );
  const { errorId, invalid } = useFieldError(save.error);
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
          <Input
            id="person-name"
            {...invalid("displayName")}
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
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
      <FormError id={errorId} error={save.error} />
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
  // One request per row. When one fails, the rows saved before it leave the form, so saving again
  // doesn't add them twice, and the error marks the failed row (it moves up by the rows that left).
  const add = useChange(async ({ rows: list, at }: ReturnType<typeof filledRows>) => {
    for (const [n, i] of list.entries()) {
      try {
        await api(`/people/${p.id}/identifiers`, { method: "POST", body: i });
      } catch (e) {
        const saved = new Set(at.slice(0, n));
        if (saved.size) {
          setRows((now) => now.filter((_, j) => !saved.has(j)));
          if (show) await detail.refetch();
        }
        throw e instanceof ApiError && e.field === "value" ? withField(e, `identifiers.${at[n]! - n}`) : e;
      }
    }
    if (show) await detail.refetch();
  });
  const { errorId, invalid } = useFieldError(add.error);
  const counts = identifierSummary(p);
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
      <IdentifierInputs
        rows={rows}
        onChange={(r) => {
          // An error names a row by its place, so it goes once the rows change.
          add.reset();
          setRows(r);
        }}
        legend="Add more"
        invalid={invalid}
        disabled={add.isPending}
      />
      {rows.length ? (
        <Button
          size="sm"
          className="self-start"
          disabled={add.isPending}
          onClick={() => add.mutate(filledRows(rows), { onSuccess: () => setRows([]) })}
        >
          Save new details
        </Button>
      ) : null}
      <FormError id={errorId} error={drop.error ?? add.error} />
    </div>
  );
}

/**
 * Listings grouped by what's happening with them, in the order a person
 * cares about: what needs them, what's still up, what's on its way out,
 * what didn't work, and what's gone. Dismissed listings ("not them") aren't shown.
 */
const GROUPS = [
  { id: "needs", title: "Needs you", statuses: ["needs_human", "pending_approval"], lane: "needs" },
  { id: "listed", title: "Still listed", statuses: ["found", "reappeared"], lane: "found" },
  { id: "progress", title: "Opt-out in progress", statuses: ["submitted", "awaiting_confirmation"], lane: "submitted" },
  { id: "failed", title: "Couldn't remove", statuses: ["failed"], lane: "failed" },
  { id: "removed", title: "Removed", statuses: ["removed"], lane: "removed" },
] as const satisfies readonly { id: string; title: string; statuses: readonly ListingStatus[]; lane: string }[];

/** One line on where a listing stands and what happens next, in plain words. */
function nextStep(l: Listing, asked: boolean): string {
  const since = shortDate(l.statusChangedAt);
  switch (l.status) {
    case "found":
      return `Found ${shortDate(l.firstSeen)}. An opt-out is queued.`;
    case "pending_approval":
      return asked
        ? "Found. Waiting for your OK before opting out."
        : `Found ${shortDate(l.firstSeen)}. An opt-out is queued.`;
    case "reappeared":
      return `Reappeared ${since} after being removed. It'll be opted out again.`;
    case "submitted":
      return `Opt-out sent ${since}. Waiting for the site to take it down.`;
    case "awaiting_confirmation":
      return `Opt-out sent ${since}. Waiting on the confirmation email.`;
    case "needs_human":
      return asked
        ? "Stuck until you do a step. It's under Waiting on you, above."
        : "Left alone for now. Open it for why. It's filed by itself if that changes.";
    case "failed":
      return `The opt-out didn't go through (${since}). Open it for what happened.`;
    case "removed":
      return `Removed ${since}. Checked again from time to time in case it reappears.`;
    default:
      return "";
  }
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The headline: one sentence on where things stand, a bar of every listing by stage, and the share removed. */
function Summary({ name, listings, tasks }: { name: string; listings: Listing[]; tasks: Task[] }) {
  const { lanes } = useStages();
  const count = (statuses: readonly ListingStatus[]) => listings.filter((l) => statuses.includes(l.status)).length;
  const removed = count(["removed"]);
  const inProgress = count(["submitted", "awaiting_confirmation"]);
  const out = listings.filter((l) => l.status !== "removed" && l.status !== "dismissed").length;
  const total = out + removed;
  const [headline, sub] =
    total === 0
      ? [
          `Nothing found for ${name} yet.`,
          "The agent searches broker sites on its schedule. Anything it finds shows up here.",
        ]
      : out === 0
        ? [
            `${name} isn't showing up on any site we know of.`,
            `${plural(removed, "listing")} removed so far. They're checked again from time to time in case they reappear.`,
          ]
        : [
            `${plural(out, "listing")} for ${name} ${out === 1 ? "is" : "are"} still up.`,
            `${[
              inProgress ? `${plural(inProgress, "opt-out")} in progress` : null,
              tasks.length ? `${plural(tasks.length, "step")} waiting on you` : null,
              `${removed} removed so far`,
            ]
              .filter(Boolean)
              .join(" · ")}.`,
          ];
  const parts = lanes.map((l) => ({
    id: l.id,
    label: l.title,
    value: count(l.statuses),
    color: `var(--lane-${l.id})`,
  }));
  return (
    <Card>
      <CardContent className="flex flex-col gap-5 pt-6">
        <div className="flex items-center gap-5">
          <Ring value={total ? removed / total : null} label="removed" />
          <div className="flex flex-col gap-1">
            <p className="text-xl font-semibold tracking-tight">{headline}</p>
            <p className="text-sm text-muted-foreground">{sub}</p>
          </div>
        </div>
        {total ? <SegmentedBar parts={parts} label="Listings by stage; the counts are listed below." /> : null}
      </CardContent>
    </Card>
  );
}

/** Listings in their groups. Each row opens the listing's drawer; the removed ones start folded away. */
function Sites({ listings }: { listings: Listing[] }) {
  const { lanes } = useStages();
  const { on } = useAutopilot();
  // While nobody is asked, a listing that waited for an OK is one more that's still up.
  const stageOf = (l: Listing) => (on && l.status === "pending_approval" ? "found" : l.status);
  const groups = GROUPS.map((g) => ({
    ...g,
    title: g.id === "needs" ? lanes.find((l) => l.id === "needs")!.title : g.title,
    rows: listings.filter((l) => (g.statuses as readonly ListingStatus[]).includes(stageOf(l))),
  })).filter((g) => g.rows.length);
  if (!groups.length) return null;
  return (
    <section aria-labelledby="sites-heading" className="flex flex-col gap-4">
      <h2 id="sites-heading" className="text-lg font-semibold">
        Where they're listed
      </h2>
      {groups.map((g) => (
        <SiteGroup key={g.id} title={g.title} lane={g.lane} rows={g.rows} folded={g.id === "removed"} />
      ))}
    </section>
  );
}

function SiteGroup({
  title,
  lane,
  rows,
  folded,
}: {
  title: string;
  lane: (typeof LANES)[number]["id"];
  rows: Listing[];
  folded: boolean;
}) {
  const { broker } = useNames();
  const { on } = useAutopilot();
  const open = useOpenListing();
  const color = LANES.find((l) => l.id === lane)?.color;
  const heading = (
    <span className={cn("flex items-center gap-2 text-sm font-semibold", color)}>
      <span className="size-2.5 rounded-full" style={{ background: `var(--lane-${lane})` }} aria-hidden />
      {title}
      <span className="text-muted-foreground tabular-nums">{rows.length}</span>
    </span>
  );
  const list = (
    <ul className="flex flex-col divide-y rounded-xl border bg-card shadow-xs">
      {rows.map((l) => (
        <li key={l.id}>
          <button
            type="button"
            onClick={() => open(l.id)}
            className="flex w-full cursor-pointer items-center gap-3 px-4 py-3 text-left first:rounded-t-xl last:rounded-b-xl hover:bg-muted/50"
          >
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate font-medium">{broker(l.broker)?.domain ?? l.broker}</span>
              <span className="text-sm text-muted-foreground">{nextStep(l, !on)}</span>
            </span>
            <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          </button>
        </li>
      ))}
    </ul>
  );
  return folded ? (
    <details className="group">
      <summary className="flex cursor-pointer list-none items-center gap-3">
        {heading}
        <span className="text-xs text-muted-foreground group-open:hidden">Show</span>
        <span className="hidden text-xs text-muted-foreground group-open:inline">Hide</span>
      </summary>
      <div className="mt-2">{list}</div>
    </details>
  ) : (
    <div className="flex flex-col gap-2">
      {heading}
      {list}
    </div>
  );
}

/** What this person still needs before their campaign can run well, with a way to each. */
function Readiness({ p, onFix }: { p: Person; onFix: () => void }) {
  const items: [boolean, string, string][] = [
    [Boolean(identifierSummary(p)), "Details to search for", "A name at least, so the agent can search."],
    [p.hasOptOutEmail, "Opt-out email", "The address opt-out forms get."],
    [p.hasMailbox, "Inbox connected", "So confirmation emails are clicked for you."],
    [p.active, "Campaign running", "Paused campaigns don't search or send opt-outs."],
  ];
  const missing = items.filter(([ok]) => !ok).length;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{missing ? "Setup" : "All set up"}</CardTitle>
        <CardDescription>
          {missing ? `${plural(missing, "thing")} left to do.` : "Everything the campaign needs is in place."}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <ul className="flex flex-col gap-2 text-sm">
          {items.map(([ok, label, help]) => (
            <li key={label} className="flex items-start gap-2">
              {ok ? (
                <CheckCircle2 aria-hidden className="mt-0.5 size-4 shrink-0 text-lane-removed" />
              ) : (
                <Circle aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
              )}
              <span className="flex flex-col">
                <span className={cn(!ok && "font-medium")}>
                  {label}
                  <span className="sr-only">{ok ? ": done" : ": not yet"}</span>
                </span>
                {!ok ? <span className="text-xs text-muted-foreground">{help}</span> : null}
              </span>
            </li>
          ))}
        </ul>
        {missing ? (
          <Button size="sm" variant="outline" className="self-start" onClick={onFix}>
            Finish setting up
          </Button>
        ) : null}
      </CardContent>
    </Card>
  );
}

function Tabs<T extends string>({
  tabs,
  value,
  onChange,
  label,
}: {
  tabs: readonly (readonly [T, string])[];
  value: T;
  onChange: (t: T) => void;
  label: string;
}) {
  return (
    <div role="tablist" aria-label={label} className="flex gap-1 border-b">
      {tabs.map(([id, title]) => (
        <button
          key={id}
          type="button"
          role="tab"
          id={`tab-${id}`}
          aria-selected={value === id}
          aria-controls={`panel-${id}`}
          onClick={() => onChange(id)}
          className={cn(
            "-mb-px cursor-pointer border-b-2 px-3 py-2 text-sm font-medium",
            value === id
              ? "border-primary text-foreground"
              : "border-transparent text-muted-foreground hover:text-foreground",
          )}
        >
          {title}
        </button>
      ))}
    </div>
  );
}

const TABS = [
  ["status", "What's happening"],
  ["settings", "Details and settings"],
] as const;
type TabId = (typeof TABS)[number][0];

export function PersonPage() {
  const { personId } = useParams({ from: "/people/$personId" });
  // A fresh page per person: nothing typed or revealed for one carries over to the next.
  return <PersonView key={personId} personId={personId} />;
}

function PersonView({ personId }: { personId: string }) {
  const people = useApi<Person[]>("/people");
  const jurisdictions = useApi<Jurisdiction[]>("/jurisdictions");
  const listings = useListings(personId);
  const tasks = useApi<Task[]>(`/tasks?person=${encodeURIComponent(personId)}&links=1`);
  const [tab, setTab] = useState<TabId>("status");
  const pause = useChange((active: boolean) => api(`/people/${personId}`, { method: "PATCH", body: { active } }));
  const openListing = useOpenListing();
  const p = people.data?.find((x) => x.id === personId);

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
  const shortcuts: [string, string, LucideIcon][] = [
    ["/board", "Their board", Columns3],
    ["/listings", "Every listing", List],
    ["/freeze", "Credit freeze", ShieldCheck],
    ["/once", "One-time steps", ListChecks],
    ["/report", "Printable report", FileText],
  ];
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
          {p.active ? (
            <Badge className="border-lane-removed text-lane-removed">Campaign running</Badge>
          ) : (
            <Badge>Paused</Badge>
          )}
        </span>
      }
      actions={
        <Button variant="outline" onClick={() => pause.mutate(!p.active)} disabled={pause.isPending}>
          {p.active ? "Pause their campaign" : "Resume their campaign"}
        </Button>
      }
    >
      <FormError error={pause.error} />
      <Tabs tabs={TABS} value={tab} onChange={setTab} label={`${p.displayName}'s page`} />

      {tab === "status" ? (
        <div role="tabpanel" id="panel-status" aria-labelledby="tab-status" className="grid gap-6 lg:grid-cols-3">
          <div className="flex min-w-0 flex-col gap-6 lg:col-span-2">
            {listings.data && tasks.data ? (
              <Summary name={p.displayName} listings={listings.data} tasks={tasks.data} />
            ) : (
              <Loading error={listings.error ?? tasks.error} />
            )}
            {tasks.data?.length ? (
              <section aria-labelledby="needs-heading" className="flex flex-col gap-3">
                <h2 id="needs-heading" className="text-lg font-semibold">
                  Waiting on you
                </h2>
                {tasks.data.map((t) => (
                  <TaskCard key={t.id} task={t} onOpenListing={openListing} />
                ))}
              </section>
            ) : null}
            {listings.data ? <Sites listings={listings.data} /> : null}
            {listings.data?.some((l) => l.status === "removed") ? <SearchLeftoversPanel key={p.id} person={p} /> : null}
          </div>
          <aside className="flex flex-col gap-6">
            <Readiness p={p} onFix={() => setTab("settings")} />
            <Card>
              <CardHeader>
                <CardTitle className="text-base">More about {p.displayName}</CardTitle>
              </CardHeader>
              <CardContent>
                <nav aria-label={`${p.displayName}'s pages`} className="flex flex-col gap-1">
                  {shortcuts.map(([to, label, Icon]) => (
                    <Link
                      key={to}
                      to={to}
                      search={search}
                      className="flex items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-muted"
                    >
                      <Icon aria-hidden className="size-4 text-muted-foreground" /> {label}
                      <ChevronRight aria-hidden className="ml-auto size-4 text-muted-foreground" />
                    </Link>
                  ))}
                </nav>
              </CardContent>
            </Card>
          </aside>
        </div>
      ) : (
        <div role="tabpanel" id="panel-settings" aria-labelledby="tab-settings">
          <PersonSettings p={p} jurisdictions={jurisdictions} />
        </div>
      )}
      <ListingDrawer />
    </Page>
  );
}

/** Everything about the person that can be changed, and removing them. */
function PersonSettings({
  p,
  jurisdictions,
}: {
  p: Person;
  jurisdictions: { data?: Jurisdiction[]; error: { message: string } | null };
}) {
  const settings = useApi<Setting[]>(`/settings?person=${encodeURIComponent(p.id)}`);
  const navigate = useNavigate();
  const [confirmRemove, setConfirmRemove] = useState(false);
  const remove = useChange(() => api(`/people/${p.id}`, { method: "DELETE" }));
  return (
    <div className="flex flex-col gap-6">
      <div className="grid gap-6 lg:grid-cols-2">
        <Section title="Who they are">
          {jurisdictions.data ? (
            <Basics key={`${p.id}|${p.displayName}|${p.jurisdiction}`} p={p} jurisdictions={jurisdictions.data} />
          ) : (
            <Loading error={jurisdictions.error} />
          )}
        </Section>
        <Section
          title="What to search for"
          description="Names, places and contact details the agent looks for on broker sites."
        >
          <Identifiers p={p} />
        </Section>
      </div>
      <Section
        id="inbox"
        title="Opt-out email and inbox"
        description="The address opt-out forms get, and the inbox their confirmation emails land in."
      >
        <PersonInbox person={p} />
      </Section>
      <Section title="Redacted ID" description="For the few sites that won't remove a listing without a photo ID.">
        <RedactedIdPanel person={p} />
      </Section>
      <Section
        title="What it may do"
        description={`Each follows the household's choice until you change it for ${p.displayName}.`}
      >
        {splitSettings(settings.data ?? []).choices.map((s) => (
          <SettingRow key={s.key} s={s} person={p.id} usage={false} />
        ))}
      </Section>
      <Section
        title="How often to check"
        description={`Each follows the household's setting until you change it for ${p.displayName}.`}
      >
        {settings.data ? (
          splitSettings(settings.data).schedule.map((s) => <SettingRow key={s.key} s={s} person={p.id} />)
        ) : (
          <Loading error={settings.error} />
        )}
      </Section>
      <Card className="border-destructive/50">
        <CardHeader>
          <CardTitle className="text-base">Remove {p.displayName}</CardTitle>
          <CardDescription>
            Deletes everything stored about them, including screenshots. It can't be undone. To stop for a while
            instead, pause their campaign.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          {confirmRemove ? (
            <div role="alert" className="flex flex-wrap items-center gap-3 text-sm">
              Remove {p.displayName} for good?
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
          ) : (
            <Button variant="destructive" size="sm" className="self-start" onClick={() => setConfirmRemove(true)}>
              <Trash2 aria-hidden /> Remove {p.displayName}
            </Button>
          )}
          <FormError error={remove.error} />
        </CardContent>
      </Card>
    </div>
  );
}

function Section({
  title,
  description,
  id,
  children,
}: {
  title: string;
  description?: string;
  id?: string;
  children: ReactNode;
}) {
  return (
    <Card id={id} className="scroll-mt-6">
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        {description ? <CardDescription>{description}</CardDescription> : null}
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  );
}
