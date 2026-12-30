import { Link } from "@tanstack/react-router";
import { CircleAlert } from "lucide-react";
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
import { GAP_TEXT, splitSettings, useAutopilot } from "../lib/autopilot";
import { useNames } from "../lib/people";
import { useSetupWizard } from "../lib/setup";
import { MonthlyChoice } from "./monthly";
import { Loading, PageNotice } from "./page";
import { SettingRow } from "./people-forms";
import { Button } from "./ui/button";
import { Checkbox, FormError, Label } from "./ui/form";
import { Switch } from "./ui/switch";

/**
 * The one switch, and the choices made with it. Turned on once, Broker Break
 * does the rest by itself; nothing here is something to come back to.
 */

const SAYS = {
  on: "On. It searches, files opt-outs, writes to companies, answers them and tries again, all by itself.",
  off: "Off. Nothing is searched, filed or sent. What was in progress picks up where it was when you turn it on.",
  unset:
    "Not turned on yet. A short setup comes first, once. From then on it also writes to hundreds of data brokers, reads their answers and follows up, and stops asking you about steps along the way.",
} as const;

/** The switch's state and what a press does. The first time, turning it on goes through setup, which asks what it may do. */
export function useAgentSwitch() {
  const { state, on, turn, error } = useAutopilot();
  const wizard = useSetupWizard();
  return {
    state,
    on,
    busy: turn.isPending,
    error,
    flip: (next: boolean) => {
      if (next && state === "unset") wizard.open();
      else turn.mutate(next);
    },
  };
}

type AgentSwitchState = ReturnType<typeof useAgentSwitch>;

/** In the header of every page. Its state is said aloud when it changes. */
export function HeaderSwitch({ agent }: { agent: AgentSwitchState }) {
  const uid = useId();
  if (!agent.state) return null;
  return (
    <div className="flex items-center gap-3">
      <span id={`${uid}-label`} className="text-sm font-medium">
        Agent
      </span>
      <span id={`${uid}-says`} role="status" className="sr-only">
        {SAYS[agent.state]}
      </span>
      <Switch
        aria-labelledby={`${uid}-label`}
        aria-describedby={`${uid}-says`}
        title={SAYS[agent.state]}
        checked={agent.on}
        busy={agent.busy}
        onCheckedChange={agent.flip}
      />
    </div>
  );
}

/** Under the header of every page: the switch couldn't be read or flipped, or the AI it runs isn't ready. */
export function AgentNotice({ agent }: { agent: AgentSwitchState }) {
  const status = useApi<Status>("/status");
  const problem = agent.on ? status.data?.agent?.problem : undefined;
  return (
    <>
      {agent.error ? <PageNotice title="The Agent switch didn't work.">{agent.error.message}</PageNotice> : null}
      {problem ? (
        <PageNotice
          title="The AI isn't ready, so nothing is searched and no forms are filled in."
          actions={
            <Button asChild size="sm" variant="outline">
              <Link to="/settings">Open Settings</Link>
            </Button>
          }
        >
          Letters still go out. {problem}
        </PageNotice>
      ) : null}
    </>
  );
}

/** What someone still lacks for everything to run, with the way to add it. One person's, or everyone's. */
export function Gaps({ personId }: { personId?: string }) {
  const { on, people } = useAutopilot();
  const { personName } = useNames();
  const gaps = people
    .filter((p) => !personId || p.personId === personId)
    .flatMap((p) => p.gaps.map((gap) => ({ personId: p.personId, gap })));
  if (!on || !gaps.length) return null;
  return (
    <ul className="flex flex-col gap-1 text-sm">
      {gaps.map((g) => (
        <li key={`${g.personId}|${g.gap}`} className="flex items-start gap-2">
          <CircleAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-lane-needs" />
          <span>
            <Link
              to="/people/$personId"
              params={{ personId: g.personId }}
              hash={g.gap === "no_consent" ? undefined : "inbox"}
              className="font-medium text-primary underline"
            >
              {personName(g.personId)}
            </Link>{" "}
            {GAP_TEXT[g.gap]}.
          </span>
        </li>
      ))}
    </ul>
  );
}

/** The same switch as a row, for Settings. */
export function AgentRow() {
  const uid = useId();
  const agent = useAgentSwitch();
  if (!agent.state) return agent.error ? <Loading error={agent.error} /> : null;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-4">
        <div>
          <p id={`${uid}-label`} className="text-sm font-medium">
            Agent
          </p>
          <p id={`${uid}-help`} role="status" className="text-sm text-muted-foreground">
            {SAYS[agent.state]} {agent.on ? "Turn it off and everything stops at once." : null}
          </p>
        </div>
        <Switch
          aria-labelledby={`${uid}-label`}
          aria-describedby={`${uid}-help`}
          checked={agent.on}
          busy={agent.busy}
          onCheckedChange={agent.flip}
        />
      </div>
      <Gaps />
      <FormError error={agent.error} />
    </div>
  );
}

export function AutopilotChoices() {
  const settings = useApi<Setting[]>("/settings");
  if (!settings.data) return <Loading error={settings.error} />;
  return (
    <div className="flex flex-col">
      <MonthlyChoice />
      <CompanyChoices />
      {splitSettings(settings.data).choices.map((s) => (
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
    <fieldset className="mt-4 flex flex-col gap-3 border-b pb-4">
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
              busy={save.isPending}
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
          busy={save.isPending}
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
