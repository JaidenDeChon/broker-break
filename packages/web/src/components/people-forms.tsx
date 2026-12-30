import { Plus, Trash2 } from "lucide-react";
import { type FormEvent, useId, useState } from "react";
import {
  ApiError,
  api,
  type IdentifierKind,
  type Jurisdiction,
  type Person,
  type PersonDetail,
  type Setting,
  useChange,
  withField,
} from "../lib/api";
import { humanize } from "../lib/utils";
import { PlaceOptions } from "./place-options";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Checkbox, FormError, Input, Label, Select, useFieldError } from "./ui/form";

/** Forms for people and their campaign settings, shared by the People pages and the setup wizard. */

export const KINDS: { kind: IdentifierKind; label: string; placeholder: string }[] = [
  { kind: "name", label: "Full name", placeholder: "Jane Q. Doe" },
  { kind: "alias", label: "Other name", placeholder: "Jane Smith" },
  { kind: "city", label: "City", placeholder: "Tempe, AZ" },
  { kind: "address", label: "Street address", placeholder: "123 Main St, Tempe, AZ 85281" },
  { kind: "phone", label: "Phone", placeholder: "480-555-0100" },
  { kind: "email", label: "Email", placeholder: "jane@example.com" },
  { kind: "dob", label: "Date of birth", placeholder: "1980-04-12" },
  { kind: "relative", label: "Relative", placeholder: "John Doe" },
];
export const kindLabel = (k: string) => KINDS.find((x) => x.kind === k)?.label ?? humanize(k);
/** The ones that look different outside the US. */
const ABROAD_PLACEHOLDER: Partial<Record<IdentifierKind, string>> = {
  city: "Berlin, Germany",
  address: "Hauptstrasse 1, 10115 Berlin, Germany",
  phone: "+49 30 1234567",
};

/** "1 full name, 2 city", or "" when there's nothing to search for. */
export const identifierSummary = (p: Pick<Person, "identifierCounts">) =>
  Object.entries(p.identifierCounts)
    .map(([k, n]) => `${n} ${kindLabel(k).toLowerCase()}`)
    .join(", ");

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
    help: "How often to check everyone's email addresses with Have I Been Pwned. Needs an HIBP key (Settings > Breach watch); no agent runs.",
  },
  "optout.send_id_without_asking": {
    title: "Send the redacted ID when a site insists",
    help: "A few sites and companies want a photo of a driver's license or state ID, with the ID number, address and barcode covered. On: the redacted ID on file is sent when they insist. Off: those are left alone while Broker Break runs by itself, and otherwise you're asked each time. Add one on each person's page, under Redacted ID.",
  },
  "letters.share_details": {
    title: "Give companies more details when they ask",
    help: "Some companies say a name and email address aren't enough to find someone. On: the address, phone number or date of birth on file is given to a company that asks for it, only what it asks for and only at its own address. Off: they're told what they have is enough.",
  },
  "captcha.ask_me": {
    title: "Ask me to pass bot checks",
    help: "Off: when a site's bot check stops the agent, it moves on and tries again later or writes to the site. On: you get a chance to pass the check in the agent's browser first, and it moves on if you don't.",
  },
  "agent.on_host": {
    title: "Run the agent on my computer",
    help: "For Claude: on, the agent runs as Claude Code on the computer Broker Break runs on, signed in with your own Claude account, instead of inside the app. Needs Claude Code installed and signed in there, and the Broker Break helper (Settings > Updates). Other AIs are picked under Settings > AI agent.",
  },
  "captcha.agent_tries": {
    title: "Let the agent try simple CAPTCHAs",
    help: 'On: for a picture puzzle like "type these letters" or "pick the crosswalks", the agent answers twice before it gives up on the page. The local model under Settings > CAPTCHAs answers if you set one up; otherwise the agent\'s own AI does. Sites\' terms forbid this. Off: it never answers one.',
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

export function SettingRow({
  s,
  person,
  usage = true,
}: {
  s: Setting;
  person?: string;
  /** False for a choice that has nothing to do with how much the AI is used. */
  usage?: boolean;
}) {
  const uid = useId();
  const save = useChange((value: number | boolean) =>
    api(`/settings/${s.key}`, { method: "PUT", body: { value, ...(person ? { person } : {}) } }),
  );
  const reset = useChange(() =>
    api(`/settings/${s.key}?person=${encodeURIComponent(person ?? "")}`, { method: "DELETE" }),
  );
  const text = SETTING_TEXT[s.key] ?? { title: s.key, help: "" };
  const id = `${uid}setting-${s.key}`;
  const own = person && "overridden" in s && s.overridden;
  return (
    <div className="flex flex-col gap-2 border-b py-4 last:border-b-0">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Label htmlFor={id}>{text.title}</Label>
          <p id={`${id}-help`} className="text-sm text-muted-foreground">
            {text.help}
          </p>
          {"off" in s && s.off ? <p className="text-sm font-medium">{s.off}</p> : null}
          {person ? (
            <p className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
              {own ? "Their own setting." : "Same as everyone (the household setting)."}
              {own ? (
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-6 px-2"
                  disabled={reset.isPending}
                  onClick={() => reset.mutate(undefined)}
                >
                  Use the household setting
                </Button>
              ) : null}
            </p>
          ) : null}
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
            {usage ? <Usage level="low" /> : null}
          </div>
        )}
      </div>
      <FormError error={save.error ?? reset.error} />
    </div>
  );
}

type IdentifierRow = { kind: IdentifierKind; value: string };

/** The rows with a value, as they're sent, and the row on screen each one came from. */
export function filledRows(rows: IdentifierRow[]) {
  const at = rows.flatMap((r, i) => (r.value.trim() ? [i] : []));
  return { rows: at.map((i) => rows[i]!), at };
}

/**
 * The API names a bad identifier by its place in what was sent ("identifiers.1").
 * This re-aims it at the row on screen, which IdentifierInputs marks.
 */
export function atRow(e: unknown, toRow: (sent: number) => number | undefined): unknown {
  const sent = e instanceof ApiError ? /^identifiers\.(\d+)$/.exec(e.field ?? "") : null;
  const row = sent ? toRow(Number(sent[1])) : undefined;
  return e instanceof ApiError && row !== undefined ? withField(e, `identifiers.${row}`) : e;
}

export function IdentifierInputs({
  abroad = false,
  rows,
  onChange,
  legend = "What to search for",
  invalid,
  disabled,
}: {
  /** The person lives outside the US, so examples show a country. */
  abroad?: boolean;
  rows: IdentifierRow[];
  onChange: (rows: IdentifierRow[]) => void;
  legend?: string;
  /** From useFieldError: marks the row an error names ("identifiers.<row>"). */
  invalid?: (field: string) => object;
  /** While the rows are saving, so they can't change under the save. */
  disabled?: boolean;
}) {
  return (
    <fieldset className="flex flex-col gap-2" disabled={disabled}>
      <legend className="mb-1 text-sm font-medium">{legend}</legend>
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
            {...invalid?.(`identifiers.${i}`)}
            aria-label={kindLabel(r.kind)}
            placeholder={(abroad && ABROAD_PLACEHOLDER[r.kind]) || KINDS.find((k) => k.kind === r.kind)?.placeholder}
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
const emptyRows = (): IdentifierRow[] => [
  { kind: "name", value: "" },
  { kind: "city", value: "" },
];

export function AddPerson({
  jurisdictions,
  onAdded,
}: {
  jurisdictions: Jurisdiction[];
  onAdded?: (p: PersonDetail) => void;
}) {
  const uid = useId();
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
  const add = useChange(async ({ body, at }: { body: unknown; at: number[] }) => {
    try {
      return await api<PersonDetail>("/people", { method: "POST", body });
    } catch (e) {
      throw atRow(e, (n) => at[n]);
    }
  });
  const { errorId, invalid } = useFieldError(add.error);
  // Once anything is filled in, the button reads as saving that work rather than starting a new person.
  const edited =
    name.trim() !== "" ||
    state !== DEFAULT_STATE ||
    consent ||
    optOutEmail.trim() !== "" ||
    rows.some((r) => r.value.trim() !== "");
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const filled = filledRows(rows);
    add.mutate(
      {
        body: {
          displayName: name,
          jurisdiction: state,
          consent,
          identifiers: filled.rows,
          ...(optOutEmail.trim() ? { optOutEmail: optOutEmail.trim() } : {}),
        },
        at: filled.at,
      },
      {
        onSuccess: (p) => {
          onAdded?.(p);
          reset();
        },
      },
    );
  };
  return (
    <form onSubmit={submit} className="flex flex-col gap-4">
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${uid}new-name`}>Name to show here</Label>
          <Input
            id={`${uid}new-name`}
            {...invalid("displayName")}
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Jane"
          />
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${uid}new-state`}>Where they live</Label>
          <Select
            id={`${uid}new-state`}
            value={state}
            onChange={(e) => setState(e.target.value)}
            aria-describedby={`${uid}state-help`}
          >
            <PlaceOptions places={jurisdictions} />
          </Select>
          <p id={`${uid}state-help`} className="text-xs text-muted-foreground">
            Where a privacy law covers them, letters and opt-outs cite it.
          </p>
        </div>
        <div className="flex flex-col gap-1 sm:col-span-2">
          <Label htmlFor={`${uid}new-optout`}>Email for opt-out forms (optional)</Label>
          <Input
            id={`${uid}new-optout`}
            type="email"
            value={optOutEmail}
            onChange={(e) => setOptOutEmail(e.target.value)}
            placeholder="jane.optout@example.com"
            {...invalid("optOutEmail", `${uid}optout-help`)}
          />
          <p id={`${uid}optout-help`} className="text-xs text-muted-foreground">
            A separate address keeps their real one off broker sites.
          </p>
        </div>
      </div>
      <IdentifierInputs
        abroad={jurisdictions.some((j) => j.code === state && j.abroad)}
        rows={rows}
        onChange={(r) => {
          // An error names a row by its place, so it goes once the rows change.
          add.reset();
          setRows(r);
        }}
        invalid={invalid}
        disabled={add.isPending}
      />
      <div className="flex items-start gap-2">
        <Checkbox id={`${uid}new-consent`} checked={consent} onChange={(e) => setConsent(e.target.checked)} required />
        <Label htmlFor={`${uid}new-consent`} className="font-normal">
          They've said yes to having their details stored here and used to ask sites to remove them.
        </Label>
      </div>
      <FormError id={errorId} error={add.error} />
      <Button type="submit" className="self-start" disabled={add.isPending}>
        {edited ? "Save" : "Add person"}
      </Button>
    </form>
  );
}
