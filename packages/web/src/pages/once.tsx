import { Check, ExternalLink, KeyRound, Undo2 } from "lucide-react";
import { useDeferredValue, useId, useRef, useState } from "react";
import { Loading, Page } from "../components/page";
import { PersonFilter, usePersonFilter } from "../components/person-filter";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card";
import { Checkbox, FormError, Input, Label, Select, useFieldError } from "../components/ui/form";
import { api, type OnceSteps, type Person, useApi, useChange } from "../lib/api";
import { shortDate } from "../lib/utils";

/**
 * Things only a person can do, once: each needs their own account, browser or
 * phone. It's a list to pick from when someone feels like it. Nothing here
 * makes a task, a reminder or a badge, and nothing else waits for it.
 */

type Step = OnceSteps["steps"][number];
type Mark = NonNullable<Step["state"]>;

const GROUP_LABEL: Record<Step["group"], string> = {
  calls_mail: "Calls and mail",
  browser: "Browsers",
  search: "Search engines",
  state: "Their state",
  identity: "Identity theft",
  carrier: "Phone companies",
  platform: "Apps and shops",
  ad_device: "Ads on phones, TVs and browsers",
};
const GROUPS = Object.keys(GROUP_LABEL) as Step["group"][];

const SHOW = [
  ["open", "Still open"],
  ["all", "Everything"],
] as const;
type Show = (typeof SHOW)[number][0];

export function OncePage() {
  const people = useApi<Person[]>("/people");
  const only = usePersonFilter();
  const [show, setShow] = useState<Show>("open");
  const uid = useId();
  const shown = (people.data ?? []).filter((p) => !only || p.id === only);
  return (
    <Page
      title="One-time steps"
      intro="A few things only you can do, because they need your own account, phone or browser. Do any of them once, whenever you like, or none: Broker Break carries on either way and never reminds you."
      actions={
        <div className="ml-auto flex flex-wrap items-center gap-4">
          <PersonFilter />
          <div className="flex items-center gap-2">
            <Label htmlFor={`${uid}-show`}>Steps</Label>
            <Select id={`${uid}-show`} className="w-36" value={show} onChange={(e) => setShow(e.target.value as Show)}>
              {SHOW.map(([id, label]) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
            </Select>
          </div>
        </div>
      }
    >
      {!people.data ? (
        <Loading error={people.error} />
      ) : shown.length ? (
        shown.map((p) => <PersonSteps key={p.id} person={p} show={show} />)
      ) : (
        <p className="text-muted-foreground">
          {only ? "That person isn't here any more." : "Add someone under People and Campaigns first."}
        </p>
      )}
      <PasswordCheck />
    </Page>
  );
}

function PersonSteps({ person, show }: { person: Person; show: Show }) {
  const path = `/people/${encodeURIComponent(person.id)}/once-steps`;
  const list = useApi<OnceSteps>(path);
  const set = useChange((v: { id: string; mark: Mark | null }) =>
    api(`${path}/${encodeURIComponent(v.id)}`, { method: "PUT", body: { mark: v.mark } }),
  );
  // A step marked just now stays in sight, so it can be put back.
  const [touched, setTouched] = useState<ReadonlySet<string>>(new Set());
  if (!list.data) return <Loading error={list.error} />;
  const { steps } = list.data;
  const done = steps.filter((s) => s.state === "done").length;
  const marked = steps.filter((s) => s.state).length;
  const shown = steps.filter((s) => show === "all" || !s.state || touched.has(s.id));
  return (
    <Card>
      <CardHeader>
        <CardTitle>{person.displayName}</CardTitle>
        <CardDescription>
          {done ? `${done} done. ` : ""}
          {steps.length - marked ? `${steps.length - marked} still open.` : "Nothing left on the list."}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-6">
        <Accounts path={path} name={person.displayName} list={list.data} />
        {GROUPS.map((g) => {
          const mine = shown.filter((s) => s.group === g);
          return mine.length ? (
            <section key={g} aria-label={`${GROUP_LABEL[g]}, ${person.displayName}`} className="flex flex-col gap-2">
              <h3 className="text-sm font-semibold">{GROUP_LABEL[g]}</h3>
              <ul className="divide-y rounded-lg border">
                {mine.map((s) => (
                  <StepRow
                    key={s.id}
                    s={s}
                    busy={set.isPending}
                    onMark={(mark) => {
                      if (set.isPending) return;
                      setTouched((t) => new Set(t).add(s.id));
                      set.mutate({ id: s.id, mark });
                    }}
                  />
                ))}
              </ul>
            </section>
          ) : null;
        })}
        <FormError error={set.error} />
      </CardContent>
    </Card>
  );
}

const NewTab = () => (
  <>
    <ExternalLink className="size-3 shrink-0" aria-hidden />
    <span className="sr-only">(opens in a new tab)</span>
  </>
);

function StepRow({ s, busy, onMark }: { s: Step; busy: boolean; onMark: (mark: Mark | null) => void }) {
  const first = useRef<HTMLButtonElement>(null);
  return (
    <li className="flex flex-wrap items-start gap-x-4 gap-y-2 p-3 text-sm">
      <div className="flex min-w-0 flex-1 basis-72 flex-col gap-1">
        <span className="flex flex-wrap items-center gap-2">
          <a
            href={s.link}
            target="_blank"
            rel="noreferrer noopener"
            className="inline-flex items-center gap-1 font-medium text-primary hover:underline"
          >
            {s.title} <NewTab />
          </a>
          {s.state ? (
            <Badge className={s.state === "done" ? "border-lane-removed/50 text-lane-removed" : ""}>
              {s.state === "done" ? `Done ${shortDate(s.markedAt)}` : "Not for them"}
            </Badge>
          ) : null}
        </span>
        <p className="text-muted-foreground">{s.what}</p>
        {s.stateNote ? (
          <p>
            {s.stateNote.note}{" "}
            <a
              href={s.stateNote.source}
              target="_blank"
              rel="noreferrer noopener"
              className="inline-flex items-center gap-1 text-primary underline"
            >
              The law <NewTab />
            </a>
          </p>
        ) : null}
        {s.more?.length ? (
          <p className="flex flex-wrap gap-x-4">
            {s.more.map((m) => (
              <a
                key={m.link}
                href={m.link}
                target="_blank"
                rel="noreferrer noopener"
                className="inline-flex items-center gap-1 text-primary underline"
              >
                {m.label} <NewTab />
              </a>
            ))}
          </p>
        ) : null}
      </div>
      <div className="flex gap-2">
        {/* One button in both states, so the keyboard's focus stays put when the step is marked. */}
        <Button
          ref={first}
          size="sm"
          variant={s.state ? "ghost" : "outline"}
          aria-disabled={busy || undefined}
          aria-label={`${s.state ? "Put back" : "Done"}: ${s.title}`}
          onClick={() => onMark(s.state ? null : "done")}
        >
          {s.state ? <Undo2 aria-hidden /> : <Check aria-hidden />} {s.state ? "Put back" : "Done"}
        </Button>
        {s.state ? null : (
          <Button
            size="sm"
            variant="ghost"
            aria-disabled={busy || undefined}
            aria-label={`Not for them: ${s.title}`}
            onClick={() => {
              first.current?.focus();
              onMark("not_mine");
            }}
          >
            Not for them
          </Button>
        )}
      </div>
    </li>
  );
}

/* The companies someone is a customer of ------------------------------------------ */

const COUNTRY = { us: "Phone companies, United States", ca: "Phone companies, Canada" } as const;

function Accounts({ path, name, list }: { path: string; name: string; list: OnceSteps }) {
  const uid = useId();
  const [find, setFind] = useState("");
  const words = useDeferredValue(find.trim().toLowerCase());
  const { accounts, choices, missingCarriers } = list;
  const [picked, setPicked] = useState(accounts);
  const save = useChange(() => api(`${path}/accounts`, { method: "PUT", body: picked }));
  const count = accounts.carriers.length + accounts.platforms.length;
  const changed =
    [...picked.carriers].sort().join() !== accounts.carriers.join() ||
    [...picked.platforms].sort().join() !== accounts.platforms.join();
  const toggle = (kind: "carriers" | "platforms", id: string, on: boolean) =>
    setPicked((p) => ({ ...p, [kind]: on ? [...p[kind], id] : p[kind].filter((x) => x !== id) }));
  const matches = (c: { name: string; brands?: string[] }) =>
    [c.name, ...(c.brands ?? [])].some((n) => n.toLowerCase().includes(words));
  const sections = [
    ...(["us", "ca"] as const).map((country) => ({
      title: COUNTRY[country],
      kind: "carriers" as const,
      items: choices.carriers.filter((c) => c.country === country && matches(c)),
    })),
    { title: "Apps and shops", kind: "platforms" as const, items: choices.platforms.filter(matches) },
  ];
  return (
    <details className="rounded-lg border bg-muted/30 p-4 text-sm" open={!count}>
      <summary className="cursor-pointer font-medium">
        {count ? `Uses ${count} of the listed companies` : `Which of these does ${name} use?`}
      </summary>
      <form
        className="mt-3 flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate(undefined);
        }}
      >
        <p className="text-muted-foreground">
          Asked once. While Broker Break is on, it writes to the ones marked "letter" by itself: stop selling the data,
          keep the account. The others only take it from the signed-in customer, so they're added to the list below.
        </p>
        <div className="flex max-w-xs flex-col gap-1">
          <Label htmlFor={`${uid}-find`}>Search</Label>
          <Input id={`${uid}-find`} value={find} onChange={(e) => setFind(e.target.value)} placeholder="Company" />
        </div>
        {sections.map((s) =>
          s.items.length ? (
            <fieldset key={s.title}>
              <legend className="mb-1 font-medium">{s.title}</legend>
              <div className="grid gap-x-4 gap-y-1.5 sm:grid-cols-2 lg:grid-cols-4">
                {s.items.map((c) => (
                  <Label key={c.id} className="flex items-center gap-2 font-normal">
                    <Checkbox
                      checked={picked[s.kind].includes(c.id)}
                      onChange={(e) => toggle(s.kind, c.id, e.target.checked)}
                    />
                    <span>
                      {c.name}
                      {c.letter ? <span className="text-xs text-muted-foreground"> · letter</span> : null}
                    </span>
                  </Label>
                ))}
              </div>
            </fieldset>
          ) : null,
        )}
        <p className="text-xs text-muted-foreground">
          Not on the list yet: {missingCarriers.map((c) => c.name).join("; ")}. Their privacy pages couldn't be read.
        </p>
        <Button type="submit" size="sm" className="self-start" disabled={save.isPending || !changed}>
          Save
        </Button>
        <FormError error={save.error} />
      </form>
    </details>
  );
}

/* A password in a leak ------------------------------------------------------------- */

function PasswordCheck() {
  const uid = useId();
  const [password, setPassword] = useState("");
  const check = useChange(() => api<{ count: number }>("/password-check", { method: "POST", body: { password } }));
  const { errorId, invalid } = useFieldError(check.error);
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <KeyRound aria-hidden className="size-5 text-primary" /> Is a password in a leak?
        </CardTitle>
        <CardDescription>
          Checked against Have I Been Pwned's list. The password is never stored or sent: only the first 5 characters of
          its scrambled form go out, which fit hundreds of passwords.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form
          className="flex flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            check.mutate(undefined, { onSettled: () => setPassword("") });
          }}
        >
          <Label htmlFor={`${uid}-pw`}>Password</Label>
          <div className="flex flex-wrap gap-2">
            <Input
              id={`${uid}-pw`}
              {...invalid("password")}
              type="password"
              autoComplete="off"
              className="max-w-sm"
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                if (check.data || check.error) check.reset();
              }}
            />
            <Button type="submit" variant="outline" disabled={!password || check.isPending}>
              Check it
            </Button>
          </div>
          <div role="status" className="text-sm">
            {check.data ? (
              check.data.count ? (
                <p className="text-destructive">
                  Yes, {check.data.count.toLocaleString()} {check.data.count === 1 ? "time" : "times"}. Stop using it
                  everywhere, starting with email and banks.
                </p>
              ) : (
                <p className="text-lane-removed">No. It isn't in any leak on that list.</p>
              )
            ) : null}
          </div>
          <FormError id={errorId} error={check.error} />
        </form>
      </CardContent>
    </Card>
  );
}
