import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { FileText, ListChecks, Send } from "lucide-react";
import { type ReactNode, useDeferredValue, useId, useState } from "react";
import { EmailThreadLink } from "../components/email-link";
import { LetterText } from "../components/letters-settings";
import { Loading, Page } from "../components/page";
import { PersonFilter, usePersonFilter } from "../components/person-filter";
import { TASK_KIND_LABEL } from "../components/task-card";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Checkbox, FormError, Input, Label, Select } from "../components/ui/form";
import { Segmented } from "../components/ui/segmented";
import { Sheet } from "../components/ui/sheet";
import { Table, Td, Th } from "../components/ui/table";
import {
  api,
  type CaseDetail,
  type Cases,
  type CaseView,
  type Companies,
  type Company,
  type Complaint,
  type Letter,
  type Person,
  type Task,
  useApi,
  useChange,
  useReveal,
} from "../lib/api";
import { ACTION_LABEL, caseLabel, caseTone, isDone, meaningInText, settledSteps, useAutopilot } from "../lib/autopilot";
import { useNames } from "../lib/people";
import { shortDate } from "../lib/utils";

/**
 * What the letters to data brokers did: every request and where it stands,
 * every company on the list, and the steps settled without asking. A record
 * to look at; nothing here waits for anyone.
 */

const VIEWS = [
  { id: "requests", label: "Requests" },
  { id: "companies", label: "Companies" },
  { id: "settled", label: "Settled without you" },
] as const;
type View = (typeof VIEWS)[number]["id"];
/** The first view has no `show` in the address. */
type OtherView = Exclude<View, "requests">;
export type RequestsSearch = { person?: string; request?: string; show?: OtherView };
export const isOtherView = (show: unknown): show is OtherView =>
  VIEWS.some((v) => v.id === show && v.id !== "requests");

export function RequestsPage() {
  const { show, request } = useSearch({ strict: false }) as RequestsSearch;
  const navigate = useNavigate();
  const view: View = show ?? "requests";
  const set = (next: Partial<RequestsSearch>) =>
    navigate({ to: "/requests", search: (prev: RequestsSearch) => ({ ...prev, ...next }) });
  return (
    <Page
      title="Requests"
      intro="Letters to data brokers and what came of each. Broker Break writes, reads the answers and follows up by itself."
      actions={view === "companies" ? undefined : <PersonFilter />}
    >
      <Segmented
        className="self-start"
        label="Show"
        options={[...VIEWS]}
        value={view}
        onChange={(v) => set({ show: v === "requests" ? undefined : v })}
      />
      {view === "requests" ? <RequestList onOpen={(id) => set({ request: id })} /> : null}
      {view === "companies" ? <CompanyList /> : null}
      {view === "settled" ? <SettledList /> : null}
      <RequestDrawer id={request} onClose={() => set({ request: undefined })} />
    </Page>
  );
}

/** The search box on the left, filters and sorting along the right. */
function Tools({ search, children }: { search: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-end gap-4">
      {search}
      <div className="ml-auto flex flex-wrap items-end gap-4">{children}</div>
    </div>
  );
}

function PickOne<T extends string>({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: T;
  onChange: (v: T) => void;
  options: readonly (readonly [T, string])[];
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1">
      <Label htmlFor={id}>{label}</Label>
      <Select id={id} className="w-48" value={value} onChange={(e) => onChange(e.target.value as T)}>
        {options.map(([v, words]) => (
          <option key={v} value={v}>
            {words}
          </option>
        ))}
      </Select>
    </div>
  );
}

function SearchBox({
  value,
  onChange,
  placeholder,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1">
      <Label htmlFor={id}>Search</Label>
      <Input
        id={id}
        className="w-64"
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );
}

/** Long tables show this many rows until asked for the rest. */
const PAGE_ROWS = 100;

function useMore(total: number) {
  const [shown, setShown] = useState(PAGE_ROWS);
  return {
    shown,
    more:
      total > shown ? (
        <Button variant="outline" className="self-center" onClick={() => setShown(shown + PAGE_ROWS)}>
          Show {Math.min(PAGE_ROWS, total - shown)} more of {total}
        </Button>
      ) : null,
  };
}

function Empty({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed px-6 py-16 text-center text-sm text-muted-foreground">
      <span className="flex size-12 items-center justify-center rounded-full bg-muted [&_svg]:size-6" aria-hidden>
        {icon}
      </span>
      {children}
    </div>
  );
}

/* Requests -------------------------------------------------------------------- */

const STANDING = [
  ["", "Any"],
  ["open", "In progress"],
  ["done", "Data gone"],
  ["stuck", "Didn't work"],
] as const;
type Standing = (typeof STANDING)[number][0];
const standingOf = (c: CaseView): Standing => (!c.outcome ? "open" : isDone(c.outcome) ? "done" : "stuck");

const REQUEST_ORDER = [
  ["moved", "Latest news"],
  ["asked", "Newest request"],
  ["company", "Company"],
] as const;
const byRequest: Record<(typeof REQUEST_ORDER)[number][0], (a: CaseView, b: CaseView) => number> = {
  moved: (a, b) => b.updatedAt.localeCompare(a.updatedAt),
  asked: (a, b) => b.openedAt.localeCompare(a.openedAt),
  company: (a, b) => a.company.localeCompare(b.company),
};

function RequestList({ onOpen }: { onOpen: (id: string) => void }) {
  const person = usePersonFilter();
  const { on } = useAutopilot();
  const { personName } = useNames();
  const cases = useApi<Cases>(person ? `/cases?person=${encodeURIComponent(person)}` : "/cases");
  const [find, setFind] = useState("");
  const [standing, setStanding] = useState<Standing>("");
  const [order, setOrder] = useState<keyof typeof byRequest>("moved");
  const words = useDeferredValue(find.trim().toLowerCase());
  const rows = (cases.data?.cases ?? [])
    .filter(
      (c) => (!standing || standingOf(c) === standing) && `${c.company} ${c.domain}`.toLowerCase().includes(words),
    )
    .sort(byRequest[order]);
  const { shown, more } = useMore(rows.length);
  if (!cases.data) return <Loading error={cases.error} />;
  if (!cases.data.cases.length) {
    return (
      <Empty icon={<Send />}>
        {on ? (
          <p>No letters yet. The first ones go out at the next check, a few an hour.</p>
        ) : (
          <>
            <p>No letters go out while Broker Break isn't switched on.</p>
            <Button asChild variant="outline" size="sm">
              <Link to="/">Go to the switch</Link>
            </Button>
          </>
        )}
      </Empty>
    );
  }
  return (
    <>
      <Counts cases={cases.data.cases} />
      <Tools search={<SearchBox value={find} onChange={setFind} placeholder="Company or website" />}>
        <PickOne label="Where it stands" value={standing} onChange={setStanding} options={STANDING} />
        <PickOne label="Sort by" value={order} onChange={setOrder} options={REQUEST_ORDER} />
      </Tools>
      <Table label="Requests to companies">
        <thead>
          <tr>
            <Th>Company</Th>
            <Th>Person</Th>
            <Th>Where it stands</Th>
            <Th>Asked</Th>
            <Th>Next</Th>
          </tr>
        </thead>
        <tbody>
          {rows.slice(0, shown).map((c) => (
            <tr key={c.id}>
              <Td>
                <Button variant="link" size="inline" onClick={() => onOpen(c.id)}>
                  {c.company}
                </Button>
                <span className="block text-xs text-muted-foreground">
                  {c.domain}
                  {c.alsoFor ? ` · and ${c.alsoFor} more at the same address` : ""}
                </span>
              </Td>
              <Td>{personName(c.personId)}</Td>
              <Td>
                <Badge className={caseTone(c)}>{caseLabel(c).label}</Badge>
              </Td>
              <Td>{shortDate(c.openedAt)}</Td>
              <Td className="text-muted-foreground">{nextOf(c)}</Td>
            </tr>
          ))}
        </tbody>
      </Table>
      <Matches n={rows.length} what="requests" />
      {more}
    </>
  );
}

/** How many rows the search and filters leave, said aloud when it changes. */
const Matches = ({ n, what }: { n: number; what: string }) => (
  <p role="status" className="text-sm text-muted-foreground">
    {n ? `${n} ${what} shown` : "Nothing matches."}
  </p>
);

function nextOf(c: CaseView) {
  if (c.outcome) return `Closed ${shortDate(c.closedAt)}`;
  if (c.state === "form") return "An agent fills in the form";
  return c.nextAt ? `Follows up ${shortDate(c.nextAt)}` : "—";
}

/** Three numbers over the table: in progress, gone, didn't work. */
function Counts({ cases }: { cases: CaseView[] }) {
  const n = (s: Standing) => cases.filter((c) => standingOf(c) === s).length;
  const tiles = [
    ["In progress", n("open"), "text-lane-submitted"],
    ["Data gone, or none held", n("done"), "text-lane-removed"],
    ["Refused, silent or unreachable", n("stuck"), "text-lane-failed"],
  ] as const;
  return (
    <dl className="grid gap-4 sm:grid-cols-3">
      {tiles.map(([label, value, tone]) => (
        <div key={label} className="flex flex-col-reverse rounded-xl border bg-card p-4 shadow-xs">
          <dt className="text-sm text-muted-foreground">{label}</dt>
          <dd className={`text-2xl font-semibold tabular-nums ${tone}`}>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function RequestDrawer({ id, onClose }: { id: string | undefined; onClose: () => void }) {
  const { personName } = useNames();
  const detail = useApi<CaseDetail>(id ? `/cases/${encodeURIComponent(id)}` : null);
  const c = detail.data;
  return (
    <Sheet
      open={Boolean(id)}
      onClose={onClose}
      title={c?.company ?? "Request"}
      description={c ? `For ${personName(c.personId)} · reference ${c.ref}` : undefined}
    >
      {!c ? (
        <Loading error={detail.error} />
      ) : (
        <div className="flex flex-col gap-6 text-sm">
          <section aria-label="Where it stands" className="flex flex-col gap-2">
            <Badge className={`self-start ${caseTone(c)}`}>{caseLabel(c).label}</Badge>
            <p>
              {caseLabel(c).says}
              {!c.outcome && c.nextAt ? ` If nothing comes, it follows up on ${shortDate(c.nextAt)}.` : ""}
            </p>
          </section>
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
            {c.address ? (
              <>
                <dt className="text-muted-foreground">Written to</dt>
                <dd className="break-all">{c.address}</dd>
              </>
            ) : null}
            {c.companies.length > 1 ? (
              <>
                <dt className="text-muted-foreground">Covers</dt>
                <dd>{c.companies.join(", ")}</dd>
              </>
            ) : null}
            <dt className="text-muted-foreground">Asked</dt>
            <dd>{shortDate(c.openedAt)}</dd>
          </dl>
          <section className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <h3 className="font-semibold">What happened</h3>
              <EmailThreadLink personId={c.personId} broker={c.broker} label="Read the emails" />
            </div>
            <ol className="flex flex-col gap-2 border-l pl-4">
              {c.history.map((h) => (
                <li key={`${h.at}${h.from}`} className="flex flex-col">
                  <span className="text-xs text-muted-foreground">{shortDate(h.at)}</span>
                  {h.from === "you" ? (
                    <span>Broker Break wrote to them</span>
                  ) : (
                    <span>
                      They wrote back: {meaningInText(h.meaning)}
                      {h.action ? <span className="text-muted-foreground"> · {ACTION_LABEL[h.action]}</span> : null}
                    </span>
                  )}
                </li>
              ))}
              {c.history.length === 0 ? <li className="text-muted-foreground">Nothing by email yet.</li> : null}
            </ol>
          </section>
          {c.complaintReady ? <ComplaintText id={c.id} /> : null}
        </div>
      )}
    </Sheet>
  );
}

/** A complaint someone could file themselves, folded away. Reading it is logged: it holds a name. */
function ComplaintText({ id }: { id: string }) {
  const [open, setOpen] = useState(false);
  const complaint = useReveal<Complaint>(open ? `/cases/${encodeURIComponent(id)}/complaint` : null);
  return (
    <section className="flex flex-col gap-2">
      <h3 className="font-semibold">A complaint, if you ever want one</h3>
      <p className="text-muted-foreground">
        The law gives this company a deadline, and it passed. Broker Break wrote the facts down but never files a
        complaint: some are sworn statements, so that's only yours to do. You can leave it.
      </p>
      {!open ? (
        <Button variant="outline" size="sm" className="self-start" onClick={() => setOpen(true)}>
          <FileText aria-hidden /> Read it
        </Button>
      ) : complaint.data ? (
        <>
          <LetterText letter={{ subject: `To ${complaint.data.regulator}`, text: complaint.data.text }} />
          <a
            href={complaint.data.page}
            target="_blank"
            rel="noreferrer noopener"
            className="self-start text-primary underline"
          >
            Their complaint page <span className="sr-only">(opens in a new tab)</span>
          </a>
        </>
      ) : (
        <Loading error={complaint.error} />
      )}
    </section>
  );
}

/* Companies ------------------------------------------------------------------- */

const COMPANY_ORDER = [
  ["name", "Name"],
  ["kind", "Kind"],
] as const;

function CompanyList() {
  const companies = useApi<Companies>("/companies");
  const [find, setFind] = useState("");
  const [kind, setKind] = useState("");
  const [order, setOrder] = useState<(typeof COMPANY_ORDER)[number][0]>("name");
  const [open, setOpen] = useState<Company | null>(null);
  const words = useDeferredValue(find.trim().toLowerCase());
  const d = companies.data;
  const labels = new Map(d?.kinds.map((k) => [k.kind, k.label]));
  const rows = (d?.companies ?? [])
    .filter((c) => (!kind || c.kind === kind) && `${c.name} ${c.domain ?? ""}`.toLowerCase().includes(words))
    .sort((a, b) =>
      order === "kind"
        ? (labels.get(a.kind) ?? "").localeCompare(labels.get(b.kind) ?? "")
        : a.name.localeCompare(b.name),
    );
  const { shown, more } = useMore(rows.length);
  if (!d) return <Loading error={companies.error} />;
  return (
    <>
      <p className="text-sm text-muted-foreground">
        {d.asked} of {d.total} companies are asked. Most are from the data broker registries of California, Oregon and
        Texas; new ones are added every month by themselves. Whole kinds are chosen under{" "}
        <Link to="/settings" hash="run" className="text-primary underline">
          Settings
        </Link>
        .
      </p>
      <Tools search={<SearchBox value={find} onChange={setFind} placeholder="Company or website" />}>
        <PickOne
          label="Kind"
          value={kind}
          onChange={setKind}
          options={[["", "Any"], ...d.kinds.map((k) => [k.kind, `${k.label} (${k.count})`] as const)]}
        />
        <PickOne label="Sort by" value={order} onChange={setOrder} options={COMPANY_ORDER} />
      </Tools>
      <Table label="Companies">
        <thead>
          <tr>
            <Th>Company</Th>
            <Th>Kind</Th>
            <Th>Asked by</Th>
            <Th>Ask them</Th>
          </tr>
        </thead>
        <tbody>
          {rows.slice(0, shown).map((c) => (
            <CompanyRow
              key={c.slug}
              c={c}
              kind={labels.get(c.kind) ?? c.kind}
              choice={d.choice}
              onOpen={() => setOpen(c)}
            />
          ))}
        </tbody>
      </Table>
      <Matches n={rows.length} what="companies" />
      {more}
      <CompanyDrawer c={open} kind={open ? (labels.get(open.kind) ?? open.kind) : ""} onClose={() => setOpen(null)} />
    </>
  );
}

const ASKED_BY = { letter: "Letter", form: "Its form, by an agent" } as const;

function CompanyRow({
  c,
  kind,
  choice,
  onOpen,
}: {
  c: Company;
  kind: string;
  choice: Companies["choice"];
  onOpen: () => void;
}) {
  const uid = useId();
  // Only this company's own change goes out, so two quick clicks can't undo each other.
  const save = useChange((ask: boolean) =>
    api(`/companies/${encodeURIComponent(c.slug)}/ask`, { method: "PUT", body: { ask } }),
  );
  // Left out with its whole kind, or by the registry choice: this row's box can't bring it back.
  const byKind = c.skipped && !choice.skip.includes(c.slug);
  return (
    <tr>
      <Td>
        <Button variant="link" size="inline" onClick={onOpen}>
          {c.name}
        </Button>
        <span className="block text-xs text-muted-foreground">
          {c.domain}
          {c.states ? ` · only for ${c.states.join(", ")}` : ""}
        </span>
      </Td>
      <Td>{kind}</Td>
      <Td>{c.by ? ASKED_BY[c.by] : <span className="text-muted-foreground">Gives no way to ask</span>}</Td>
      <Td>
        <Checkbox
          aria-label={`Ask ${c.name}`}
          checked={!c.skipped && Boolean(c.by)}
          disabled={byKind || !c.by}
          busy={save.isPending}
          aria-describedby={byKind ? `${uid}-why` : undefined}
          onChange={(e) => save.mutate(e.target.checked)}
        />
        {byKind ? (
          <span id={`${uid}-why`} className="block text-xs text-muted-foreground">
            Left out in Settings
          </span>
        ) : null}
        <FormError error={save.error} />
      </Td>
    </tr>
  );
}

function CompanyDrawer({ c, kind, onClose }: { c: Company | null; kind: string; onClose: () => void }) {
  const people = useApi<Person[]>("/people");
  const [person, setPerson] = useState("");
  const letter = useReveal<Letter & { to: string | null }>(
    c && person ? `/people/${encodeURIComponent(person)}/letters/${encodeURIComponent(c.slug)}` : null,
  );
  return (
    <Sheet
      open={Boolean(c)}
      onClose={() => {
        setPerson("");
        onClose();
      }}
      title={c?.name ?? ""}
      description={kind}
    >
      {c ? (
        <div className="flex flex-col gap-5 text-sm">
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
            <dt className="text-muted-foreground">Website</dt>
            <dd>{c.domain ?? "—"}</dd>
            <dt className="text-muted-foreground">Asked by</dt>
            <dd>{c.by ? ASKED_BY[c.by] : "It gives no address or form"}</dd>
            <dt className="text-muted-foreground">On a state registry</dt>
            <dd>{c.registered ? "Yes" : "No"}</dd>
            {c.page ? (
              <>
                <dt className="text-muted-foreground">Privacy page</dt>
                <dd>
                  <a
                    href={c.page}
                    target="_blank"
                    rel="noreferrer noopener"
                    className="break-all text-primary underline"
                  >
                    {c.page}
                    <span className="sr-only"> (opens in a new tab)</span>
                  </a>
                </dd>
              </>
            ) : null}
          </dl>
          <section className="flex flex-col gap-2">
            <h3 className="font-semibold">Send it yourself</h3>
            <p className="text-muted-foreground">
              Broker Break sends this letter by itself. Here it is ready to copy, for a company you'd rather write to on
              your own.
            </p>
            <PickOne
              label="For"
              value={person}
              onChange={setPerson}
              options={[["", "Pick someone"], ...(people.data ?? []).map((p) => [p.id, p.displayName] as const)]}
            />
            {letter.data ? (
              <>
                {letter.data.to ? <p>To {letter.data.to}</p> : null}
                <LetterText letter={letter.data} />
              </>
            ) : person ? (
              letter.error ? (
                <p className="text-muted-foreground">
                  {letter.error.code === "broker_not_found"
                    ? "Letters are ready here once Broker Break is switched on."
                    : letter.error.message}
                </p>
              ) : (
                <Loading />
              )
            ) : null}
          </section>
        </div>
      ) : null}
    </Sheet>
  );
}

/* Settled without asking --------------------------------------------------------- */

function SettledList() {
  const person = usePersonFilter();
  const { personName, broker } = useNames();
  const tasks = useApi<Task[]>(person ? `/tasks?all=1&person=${encodeURIComponent(person)}` : "/tasks?all=1");
  const [kind, setKind] = useState("");
  const all = settledSteps(tasks.data ?? []);
  const rows = all.filter((t) => !kind || t.kind === kind);
  const { shown, more } = useMore(rows.length);
  if (!tasks.data) return <Loading error={tasks.error} />;
  if (!all.length) {
    return (
      <Empty icon={<ListChecks />}>
        <p>Nothing yet. When a step would have needed you, what Broker Break did instead shows up here.</p>
      </Empty>
    );
  }
  const kinds = [...new Set(all.map((t) => t.kind))];
  return (
    <>
      <Tools
        search={
          <p className="text-sm text-muted-foreground">
            Steps that would have needed you, and what Broker Break did instead. There's nothing to do here.
          </p>
        }
      >
        <PickOne
          label="Kind of step"
          value={kind}
          onChange={setKind}
          options={[["", "Any"], ...kinds.map((k) => [k, STEP_LABEL[k] ?? TASK_KIND_LABEL[k]] as const)]}
        />
      </Tools>
      <ul className="flex flex-col divide-y rounded-xl border bg-card shadow-sm">
        {rows.slice(0, shown).map((t) => (
          <li key={t.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-4 py-3 text-sm">
            <span className="font-medium">
              {STEP_LABEL[t.kind] ?? TASK_KIND_LABEL[t.kind]}
              {t.brokerSlug ? ` · ${broker(t.brokerSlug)?.name ?? t.brokerSlug}` : ""}
            </span>
            {t.personId ? <span className="text-muted-foreground">{personName(t.personId)}</span> : null}
            <span className="ml-auto text-xs text-muted-foreground">{shortDate(t.doneAt)}</span>
            <span className="basis-full text-muted-foreground">{t.kind === "notice" ? t.notes : t.closedWhy}</span>
          </li>
        ))}
      </ul>
      {more}
    </>
  );
}

/** The kinds as things that came up, where the task's own label asks something. */
const STEP_LABEL: Partial<Record<Task["kind"], string>> = {
  review_match: "Maybe someone else",
  approve: "Wants an ID",
  id_upload: "Wants an ID",
  captcha: "Bot check",
  phone: "Only by phone",
  payment: "Wants money",
  manual: "No agent can do it",
  recheck: "Can't be checked",
  setup: "One-time step",
  draft_review: "New site worked out",
  search: "Turned the agent away",
  new_broker: "New data broker",
  take_over: "Bot check",
};
