import { Link } from "@tanstack/react-router";
import { Check, ChevronLeft, ChevronRight, Zap } from "lucide-react";
import { type ReactNode, useEffect } from "react";
import { api, type Jurisdiction, type Person, type Setting, type SetupProgress, useApi, useChange } from "../lib/api";
import { splitSettings, useAutopilot } from "../lib/autopilot";
import { SETUP_STEPS, type SetupStep, useSetupWizard } from "../lib/setup";
import { cn } from "../lib/utils";
import { AgentSetup } from "./agent-setup";
import { AutopilotChoices } from "./autopilot";
import { FirstRunNotice } from "./first-run-notice";
import { BreachWatchSetup, Done } from "./integrations";
import { Loading } from "./page";
import { AddPerson, SettingRow } from "./people-forms";
import { PersonInbox } from "./person-inbox";
import { Button } from "./ui/button";
import { Dialog } from "./ui/dialog";
import { FormError } from "./ui/form";

/**
 * First-time setup, in a dialog: the steps down the left, the open one on
 * the right. A step that's already done (the installer set up the AI, say)
 * is dimmed and skipped over, but can be opened again to change it. Each
 * step saves as it goes, so closing halfway loses nothing.
 */

type StepInfo = {
  title: string;
  /** Under the title in the step list. */
  note: string;
  intro: string;
  optional?: boolean;
};

const STEPS: Record<SetupStep, StepInfo> = {
  welcome: {
    title: "Before you start",
    note: "What this app does",
    intro: "A short read on what Broker Break does, what it can't, and who sees what.",
  },
  agent: {
    title: "AI agent",
    note: "Who does the searching",
    intro:
      "The searching and form-filling is done by an AI you pick. You can save more than one setup and switch between them later.",
  },
  people: {
    title: "People",
    note: "Who to protect",
    intro:
      "Add each person you're protecting. You can add more, and change everything here, under People and Campaigns.",
  },
  inbox: {
    title: "Opt-out inbox",
    note: "Letters and links",
    intro:
      "Give each person a separate address for opt-outs, and connect its inbox. Letters to data brokers go out from it, their answers are read there, and confirmation links are opened for you. Without one, only opt-out forms are filled in.",
  },
  breaches: {
    title: "Breach watch",
    note: "Optional, paid",
    optional: true,
    intro: "Hear when anyone's email address turns up in a data breach.",
  },
  schedule: {
    title: "How often to check",
    note: "Defaults are fine",
    intro:
      "How often to look for each person. More frequent checks find things sooner and use more tokens. Each person can have their own later.",
  },
  run: {
    title: "What it may do",
    note: "Asked once",
    intro:
      "Broker Break won't stop to ask you things while it runs, so these are answered here, once. The answers below are fine for most people.",
  },
  finish: {
    title: "Turn it on",
    note: "Then you're done",
    intro:
      "From here Broker Break searches, files opt-outs, writes to companies, answers them and tries again by itself. There's nothing to come back for.",
  },
};

/** Which steps are done, from the server's view of setup. */
function doneSteps(p: SetupProgress, on: boolean): Record<SetupStep, boolean> {
  return {
    welcome: Boolean(p.finishedAt) || p.people.done,
    agent: p.agent.done,
    people: p.people.done,
    inbox: p.inbox.done,
    breaches: p.breachWatch.done,
    // The defaults work as they are.
    schedule: true,
    // An install from before the switch has these two left.
    run: on,
    finish: on,
  };
}

/** Where to open: the first step not done yet. */
const firstOpen = (done: Record<SetupStep, boolean>): SetupStep =>
  SETUP_STEPS.find((s) => !done[s] && !STEPS[s].optional) ?? SETUP_STEPS.find((s) => !done[s]) ?? "finish";

function StepList({
  current,
  done,
  onPick,
}: {
  current: SetupStep;
  done: Record<SetupStep, boolean>;
  onPick: (s: SetupStep) => void;
}) {
  return (
    <nav
      aria-label="Setup steps"
      className="border-b bg-muted/40 p-3 pr-12 md:w-64 md:pr-5 md:shrink-0 md:border-r md:border-b-0 md:p-5"
    >
      <p className="mb-3 hidden px-2 text-sm font-semibold md:block">Set up Broker Break</p>
      <ol className="flex gap-1 overflow-x-auto md:flex-col">
        {SETUP_STEPS.map((s, i) => {
          const isDone = done[s] && s !== current;
          return (
            <li key={s} className="shrink-0">
              <button
                type="button"
                onClick={() => onPick(s)}
                aria-current={s === current ? "step" : undefined}
                className={cn(
                  "flex w-full items-start gap-3 rounded-lg px-2 py-2 text-left transition-colors hover:bg-muted",
                  s === current && "bg-primary-soft",
                  // Done steps are dimmed, not hidden: they can be opened again.
                  isDone && "opacity-60",
                )}
              >
                <span
                  aria-hidden
                  className={cn(
                    "mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full border text-xs font-semibold tabular-nums",
                    s === current && "border-primary bg-primary text-primary-foreground",
                    done[s] && s !== current && "border-lane-removed text-lane-removed",
                  )}
                >
                  {done[s] && s !== current ? <Check className="size-3.5" /> : i + 1}
                </span>
                <span className="hidden flex-col md:flex">
                  <span className={cn("text-sm", s === current && "font-semibold")}>{STEPS[s].title}</span>
                  <span className="text-xs text-muted-foreground">
                    {done[s] && s !== "schedule" && s !== "welcome" && s !== "run" ? "Done" : STEPS[s].note}
                  </span>
                </span>
                <span className="sr-only md:hidden">
                  {STEPS[s].title}
                  {done[s] ? " (done)" : ""}
                </span>
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

/** "Already done" above a step that was set up before, from the installer or earlier. */
function AlreadyDone({ children }: { children: ReactNode }) {
  return (
    <p className="flex flex-wrap items-center gap-2 rounded-lg border border-lane-removed/50 bg-muted/40 p-3 text-sm">
      <Done>Done</Done> {children}
    </p>
  );
}

function PeopleStep({ progress }: { progress: SetupProgress }) {
  const people = useApi<Person[]>("/people");
  const jurisdictions = useApi<Jurisdiction[]>("/jurisdictions");
  return (
    <div className="flex flex-col gap-5">
      {people.data?.length ? (
        <div className="flex flex-col gap-2">
          <AlreadyDone>
            {progress.people.count === 1 ? "1 person is" : `${progress.people.count} people are`} being protected:{" "}
            {people.data.map((p) => p.displayName).join(", ")}. Add anyone else below.
          </AlreadyDone>
        </div>
      ) : null}
      {jurisdictions.data ? <AddPerson jurisdictions={jurisdictions.data} /> : <Loading error={jurisdictions.error} />}
    </div>
  );
}

function InboxStep() {
  const people = useApi<Person[]>("/people");
  if (!people.data) return <Loading error={people.error} />;
  if (!people.data.length) return <p className="text-muted-foreground">Add someone first, under People.</p>;
  return (
    <div className="flex flex-col gap-6">
      {people.data.map((p) => (
        <section key={p.id} aria-label={p.displayName} className="flex flex-col gap-3 rounded-xl border p-4">
          <h3 className="font-semibold">{p.displayName}</h3>
          <PersonInbox person={p} />
        </section>
      ))}
    </div>
  );
}

function ScheduleStep() {
  const settings = useApi<Setting[]>("/settings");
  return settings.data ? (
    <div>
      {splitSettings(settings.data).schedule.map((s) => (
        <SettingRow key={s.key} s={s} />
      ))}
    </div>
  ) : (
    <Loading error={settings.error} />
  );
}

function FinishStep({ progress, done }: { progress: SetupProgress; done: Record<SetupStep, boolean> }) {
  const wizard = useSetupWizard();
  const { on } = useAutopilot();
  const finish = useChange(async () => {
    await api("/setup/finish", { method: "POST" });
    if (!on) await api("/autopilot", { method: "PUT", body: { on: true } });
  });
  const rows = (["agent", "people", "inbox", "breaches"] as const).map((s) => ({ s, ok: done[s] }));
  return (
    <div className="flex flex-col gap-5">
      <ul className="flex flex-col divide-y rounded-xl border">
        {rows.map(({ s, ok }) => (
          <li key={s} className="grid grid-cols-[8rem_1fr_auto] items-center gap-3 p-3 text-sm">
            <span className="font-medium">{STEPS[s].title}</span>
            <span className={ok ? "text-lane-removed" : "text-muted-foreground"}>
              {ok
                ? "Ready"
                : s === "agent"
                  ? (progress.agent.problem ?? "Not set up")
                  : STEPS[s].optional
                    ? "Skipped"
                    : s === "inbox"
                      ? "Not connected, so no letters go out"
                      : "Not set up"}
            </span>
            <Button size="sm" variant="ghost" onClick={() => wizard.goTo(s)}>
              {ok ? "Change" : "Set up"}
            </Button>
          </li>
        ))}
      </ul>
      <p className="text-sm text-muted-foreground">
        Change any of this later: people and how often they're checked under{" "}
        <Link to="/people" className="text-primary underline" onClick={() => wizard.close()}>
          People and Campaigns
        </Link>
        , and the AI and what it may do under{" "}
        <Link to="/settings" className="text-primary underline" onClick={() => wizard.close()}>
          Settings
        </Link>
        . The Agent switch is at the top right of every page. This guide is in Settings too.
      </p>
      <Button
        className="self-start"
        disabled={finish.isPending || !progress.people.done}
        title={progress.people.done ? undefined : "Add someone first"}
        onClick={() => finish.mutate(undefined, { onSuccess: () => wizard.close() })}
      >
        <Zap aria-hidden /> {on ? "Finish" : "Turn it on"}
      </Button>
      <FormError error={finish.error} />
    </div>
  );
}

function StepBody({
  step,
  progress,
  done,
}: {
  step: SetupStep;
  progress: SetupProgress;
  done: Record<SetupStep, boolean>;
}) {
  switch (step) {
    case "welcome":
      return <FirstRunNotice />;
    case "agent":
      return (
        <div className="flex flex-col gap-4">
          {progress.agent.done ? (
            <AlreadyDone>
              The AI is set up and ready, from the installer or earlier. Add another or switch below.
            </AlreadyDone>
          ) : null}
          <AgentSetup bare />
        </div>
      );
    case "people":
      return <PeopleStep progress={progress} />;
    case "inbox":
      return <InboxStep />;
    case "breaches":
      return <BreachWatchSetup progress={progress.breachWatch} />;
    case "schedule":
      return <ScheduleStep />;
    case "run":
      return <AutopilotChoices />;
    case "finish":
      return <FinishStep progress={progress} done={done} />;
  }
}

export function SetupWizard() {
  const wizard = useSetupWizard();
  const open = Boolean(wizard.step);
  const progress = useApi<SetupProgress>(open ? "/setup/progress" : null);
  const { on } = useAutopilot();
  const done = progress.data ? doneSteps(progress.data, on) : null;
  // "next" opens where setup left off, once it's known where that is.
  useEffect(() => {
    if (wizard.step === "next" && done) wizard.goTo(firstOpen(done));
  }, [wizard.step, done, wizard.goTo]);
  const step = wizard.step && wizard.step !== "next" ? wizard.step : null;
  const i = step ? SETUP_STEPS.indexOf(step) : -1;
  // Next skips steps already done (dimmed in the list), except the last.
  const next = done ? SETUP_STEPS.slice(i + 1).find((s) => !done[s] || s === "finish") : SETUP_STEPS[i + 1];
  const info = step ? STEPS[step] : null;

  return (
    <Dialog
      open={open}
      onClose={wizard.close}
      title="Set up Broker Break"
      description="A guide through first-time setup."
      bare
      className="h-[min(48rem,calc(100dvh-2rem))] max-w-5xl md:flex-row"
    >
      {!progress.data || !done || !step || !info ? (
        <div className="p-8">
          <Loading error={progress.error} />
        </div>
      ) : (
        <>
          <StepList current={step} done={done} onPick={wizard.goTo} />
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <header className="border-b p-5 pr-12 md:px-8 md:pt-7">
              <p className="text-xs font-medium text-muted-foreground">
                Step {i + 1} of {SETUP_STEPS.length}
                {info.optional ? " · optional" : ""}
              </p>
              <h2 className="text-xl font-semibold tracking-tight">{info.title}</h2>
              <p className="mt-1 max-w-prose text-sm text-muted-foreground">{info.intro}</p>
            </header>
            <div className="min-h-0 flex-1 overflow-y-auto p-5 md:px-8">
              <StepBody step={step} progress={progress.data} done={done} />
            </div>
            {step === "finish" ? null : (
              <footer className="flex items-center gap-2 border-t p-4 md:px-8">
                <Button variant="ghost" disabled={i === 0} onClick={() => wizard.goTo(SETUP_STEPS[i - 1]!)}>
                  <ChevronLeft aria-hidden /> Back
                </Button>
                <span className="ml-auto text-xs text-muted-foreground">Each step saves as you go.</span>
                <Button onClick={() => next && wizard.goTo(next)}>
                  {info.optional && !done[step] ? "Skip for now" : "Next"} <ChevronRight aria-hidden />
                </Button>
              </footer>
            )}
          </div>
        </>
      )}
    </Dialog>
  );
}
