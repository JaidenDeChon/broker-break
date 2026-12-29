import { Link } from "@tanstack/react-router";
import { CircleAlert, Power, Zap } from "lucide-react";
import { useId } from "react";
import {
  api,
  type Companies,
  type CompanyChoice,
  type CompanyKind,
  type Setting,
  type Status,
  useApi,
  useChange,
} from "../lib/api";
import { GAP_TEXT, useAutopilot } from "../lib/autopilot";
import { useNames } from "../lib/people";
import { useSetupWizard } from "../lib/setup";
import { cn } from "../lib/utils";
import { Loading } from "./page";
import { SettingRow } from "./people-forms";
import { Button } from "./ui/button";
import { Checkbox, FormError, Label } from "./ui/form";
import { Switch } from "./ui/switch";

/**
 * The one switch, and the choices made with it. Turned on once, Broker Break
 * does the rest by itself; nothing here is something to come back to.
 */

const SAYS = {
  on: {
    title: "Broker Break is on",
    text: "It searches, files opt-outs, writes to companies, answers them and tries again, all by itself.",
  },
  off: {
    title: "Broker Break is switched off",
    text: "Nothing is searched, filed or sent. What was in progress picks up where it was when you turn it on.",
  },
  unset: {
    title: "Turn it on once, and it runs by itself",
    text: "It then also writes to hundreds of data brokers, reads their answers and follows up, and stops asking you about steps along the way.",
  },
} as const;

/** What someone still lacks for everything to run, with the way to add it. */
function Gaps() {
  const { people } = useAutopilot();
  const { personName } = useNames();
  const status = useApi<Status>("/status");
  const gaps = people.flatMap((p) => p.gaps.map((gap) => ({ personId: p.personId, gap })));
  const noAgent = status.data?.agent?.problem;
  if (!gaps.length && !noAgent) return null;
  return (
    <ul className="flex flex-col gap-1 text-sm">
      {noAgent ? (
        <li className="flex items-start gap-2">
          <CircleAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-lane-needs" />
          <span>
            <Link to="/settings" className="font-medium text-primary underline">
              The AI
            </Link>{" "}
            isn't ready, so nothing is searched and no forms are filled in. Letters still go out. {noAgent}
          </span>
        </li>
      ) : null}
      {gaps.map(({ personId, gap }) => (
        <li key={`${personId}|${gap}`} className="flex items-start gap-2">
          <CircleAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-lane-needs" />
          <span>
            <Link
              to="/people/$personId"
              params={{ personId }}
              hash={gap === "no_consent" ? undefined : "inbox"}
              className="font-medium text-primary underline"
            >
              {personName(personId)}
            </Link>{" "}
            {GAP_TEXT[gap]}.
          </span>
        </li>
      ))}
    </ul>
  );
}

/** At the top of the Overview: on or off, and the switch. */
export function AutopilotCard() {
  const uid = useId();
  const { state, on, turn, error } = useAutopilot();
  const wizard = useSetupWizard();
  if (!state) return error ? <Loading error={error} /> : null;
  const { title, text } = SAYS[state];
  return (
    <section
      aria-labelledby={`${uid}-title`}
      className={cn(
        "flex flex-col gap-3 rounded-xl border bg-card p-5 shadow-sm",
        state === "unset" && "border-primary/40 bg-primary-soft",
      )}
    >
      <div className="flex flex-wrap items-center gap-4">
        <span
          aria-hidden
          className={cn(
            "grid size-10 shrink-0 place-items-center rounded-lg",
            on ? "bg-lane-removed/15 text-lane-removed" : "bg-muted text-muted-foreground",
            state === "unset" && "bg-card text-primary",
          )}
        >
          {on ? <Zap className="size-5" /> : <Power className="size-5" />}
        </span>
        <div className="min-w-0 flex-1 basis-64">
          <h2 id={`${uid}-title`} className="font-semibold">
            {title}
          </h2>
          <p className="text-sm text-muted-foreground">{text}</p>
        </div>
        {state === "unset" ? (
          <Button onClick={() => wizard.open("run")}>
            <Zap aria-hidden /> Set it up
          </Button>
        ) : (
          <Switch
            aria-label="Run Broker Break by itself"
            checked={on}
            disabled={turn.isPending}
            onCheckedChange={(v) => turn.mutate(v)}
          />
        )}
      </div>
      {on ? <Gaps /> : null}
      <FormError error={turn.error} />
    </section>
  );
}

/** The same switch as a row, for Settings and the end of setup. */
export function AutopilotRow() {
  const uid = useId();
  const { state, on, turn } = useAutopilot();
  if (!state) return null;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-4">
        <div>
          <p id={`${uid}-label`} className="text-sm font-medium">
            Run Broker Break by itself
          </p>
          <p id={`${uid}-help`} className="text-sm text-muted-foreground">
            {on ? SAYS.on.text : SAYS.unset.text} Turn it off and everything stops at once.
          </p>
        </div>
        <Switch
          aria-labelledby={`${uid}-label`}
          aria-describedby={`${uid}-help`}
          checked={on}
          disabled={turn.isPending}
          onCheckedChange={(v) => turn.mutate(v)}
        />
      </div>
      {on ? <Gaps /> : null}
      <FormError error={turn.error} />
    </div>
  );
}

/** Yes-or-no choices for the whole household, asked once. A person can have their own on their page. */
export const CHOICE_KEYS = ["letters.share_details", "optout.send_id_without_asking", "captcha.ask_me"];

export function AutopilotChoices() {
  const settings = useApi<Setting[]>("/settings");
  if (!settings.data) return <Loading error={settings.error} />;
  return (
    <div className="flex flex-col">
      <CompanyChoices />
      {settings.data
        .filter((s) => CHOICE_KEYS.includes(s.key))
        .map((s) => (
          <SettingRow key={s.key} s={s} usage={false} />
        ))}
    </div>
  );
}

/** Which kinds of company get a letter. */
function CompanyChoices() {
  const uid = useId();
  const companies = useApi<Companies>("/companies");
  const save = useChange((choice: Partial<CompanyChoice>) => api("/companies/choice", { method: "PUT", body: choice }));
  const d = companies.data;
  if (!d) return <Loading error={companies.error} />;
  const { skipKinds, registeredOnly } = d.choice;
  const toggle = (kind: CompanyKind, write: boolean) =>
    save.mutate({ skipKinds: write ? skipKinds.filter((k) => k !== kind) : [...skipKinds, kind] });
  const days = Math.ceil(d.asked / d.lettersPerDay);
  return (
    <fieldset className="flex flex-col gap-3 border-b pb-4" disabled={save.isPending}>
      <legend className="text-sm font-medium">Companies to write to</legend>
      <p className="text-sm text-muted-foreground">
        {d.asked} of {d.total} data brokers get a letter from each person's opt-out inbox, at most {d.lettersPerDay} a
        day, so the first round takes about {days} days. A letter gives a name, city and email addresses, never a street
        or phone number.
      </p>
      <div className="grid gap-x-6 gap-y-2 sm:grid-cols-2">
        {d.kinds.map((k) => (
          <div key={k.kind} className="flex items-center gap-2">
            <Checkbox
              id={`${uid}-${k.kind}`}
              checked={!skipKinds.includes(k.kind)}
              onChange={(e) => toggle(k.kind, e.target.checked)}
            />
            <Label htmlFor={`${uid}-${k.kind}`} className="flex-1 font-normal">
              {k.label}
            </Label>
            <span className="text-xs text-muted-foreground tabular-nums">{k.count}</span>
          </div>
        ))}
      </div>
      <div className="flex items-center gap-2">
        <Checkbox
          id={`${uid}-registered`}
          checked={registeredOnly}
          onChange={(e) => save.mutate({ registeredOnly: e.target.checked })}
        />
        <Label htmlFor={`${uid}-registered`} className="font-normal">
          Only companies on a state's official data broker registry
        </Label>
      </div>
      {d.problem ? <p className="text-sm text-lane-needs">{d.problem}</p> : null}
      <FormError error={save.error} />
    </fieldset>
  );
}
