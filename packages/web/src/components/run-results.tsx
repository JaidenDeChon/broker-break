import {
  CalendarClock,
  CircleCheck,
  CircleX,
  FileSearch,
  Hand,
  Hash,
  ListChecks,
  type LucideIcon,
  MailCheck,
  RotateCw,
  ScrollText,
  Send,
  ShieldAlert,
  Sparkles,
  Trash2,
  UserRoundCheck,
} from "lucide-react";
import { useState } from "react";
import type { RunDetail, Task } from "../lib/api";
import { useNames } from "../lib/people";
import {
  byUrgency,
  type ChipKind,
  type Job,
  jobChips,
  runTasks,
  runTotals,
  type Tone,
  tally,
  verdict,
} from "../lib/run-results";
import { STATUS } from "../lib/runs";
import { cn } from "../lib/utils";
import { StatusIcon } from "./live-run";
import { TASK_KIND_LABEL, TaskCard } from "./task-card";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Card } from "./ui/card";
import { KpiTile, SegmentedBar } from "./widgets";

const TONE: Record<Tone, string> = {
  removed: "border-lane-removed/40 text-lane-removed",
  found: "border-lane-found/40 text-lane-found",
  submitted: "border-lane-submitted/40 text-lane-submitted",
  needs: "border-lane-needs/40 text-lane-needs",
  failed: "border-lane-failed/40 text-lane-failed",
  muted: "text-muted-foreground",
};

const CHIP_ICON: Record<ChipKind, LucideIcon> = {
  listing: FileSearch,
  clear: CircleCheck,
  review: UserRoundCheck,
  gone: Trash2,
  still: FileSearch,
  sent: Send,
  waiting: MailCheck,
  ref: Hash,
  blocked: ShieldAlert,
  error: CircleX,
  task: Hand,
  retry: RotateCw,
  recheck: CalendarClock,
  broker: Sparkles,
  draft: ScrollText,
  unfinished: CircleX,
};

/** The verdict's tinted ring, in the run's color. */
const RING: Partial<Record<RunDetail["status"], string>> = {
  passed: "bg-lane-removed/10 ring-lane-removed/30",
  attention: "bg-lane-needs/10 ring-lane-needs/30",
  failed: "bg-lane-failed/10 ring-lane-failed/30",
};

/**
 * A finished run at a glance: its verdict and why, what it changed, the steps
 * it left for a person, and each job's outcome. Picking a job opens its log
 * in the pipeline below.
 */
export function RunResults({
  run,
  tasks,
  lastWords,
  onShowLog,
}: {
  run: RunDetail;
  tasks: Task[];
  /** Each job's last words from the AI, blanked like the log. */
  lastWords: Map<string, string>;
  onShowLog: (jobId: string) => void;
}) {
  const v = verdict(run);
  const n = tally(run);
  const t = runTotals(run);
  const open = runTasks(run, tasks);
  return (
    <section aria-labelledby="run-results" className="flex flex-col gap-4">
      <h2 id="run-results" className="sr-only">
        Results
      </h2>
      <div className="grid gap-4 lg:grid-cols-5">
        <Card className={cn("flex flex-col gap-4 p-5 lg:col-span-2")}>
          <div className="flex items-start gap-4">
            <span
              className={cn(
                "grid size-14 shrink-0 place-items-center rounded-full ring-4",
                RING[run.status] ?? "bg-muted ring-border",
              )}
            >
              <StatusIcon status={run.status} className="size-7" />
            </span>
            <div className="min-w-0">
              <p className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
                {STATUS[run.status].label}
              </p>
              <p className="text-xl font-semibold tracking-tight">{v.title}</p>
              {v.why ? <p className="mt-0.5 text-sm text-muted-foreground">{v.why}</p> : null}
            </div>
          </div>
          {run.jobs.length ? (
            <SegmentedBar
              label={`${run.jobs.length} jobs: ${n.passed} done, ${n.attention} need a look, ${n.failed} failed, ${n.unfinished} didn't finish.`}
              parts={[
                { id: "passed", label: "Done", value: n.passed, color: "var(--lane-removed)" },
                { id: "attention", label: "Needs a look", value: n.attention, color: "var(--lane-needs)" },
                { id: "failed", label: "Error", value: n.failed, color: "var(--lane-failed)" },
                ...(n.unfinished
                  ? [
                      {
                        id: "unfinished",
                        label: "Didn't finish",
                        value: n.unfinished,
                        color: "var(--muted-foreground)",
                      },
                    ]
                  : []),
              ]}
            />
          ) : null}
        </Card>
        <div className="grid grid-cols-2 gap-4 lg:col-span-3">
          <KpiTile
            label="New listings"
            icon={FileSearch}
            value={t.newListings}
            sub={
              t.toReview
                ? `${t.toReview} for you to check`
                : t.newSites
                  ? `${t.newSites} new sites found`
                  : "found this run"
            }
          />
          <KpiTile label="Opt-outs sent" icon={Send} value={t.sent} sub="asked to remove a listing" />
          <KpiTile
            label="Confirmed gone"
            icon={Trash2}
            value={t.gone}
            sub={t.stillUp ? `${t.stillUp} still up` : "rechecked and removed"}
          />
          <KpiTile
            label="Waiting on you"
            icon={Hand}
            value={open.length}
            sub={open.length ? "steps below" : t.retrying ? `${t.retrying} retry on their own` : "nothing to do"}
          />
        </div>
      </div>

      {open.length ? <NeedsYou tasks={open} /> : null}

      <div>
        <h3 className="mb-2 flex items-center gap-2 font-semibold">
          <ListChecks className="size-4 text-muted-foreground" aria-hidden />
          Job by job
        </h3>
        <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {byUrgency(run.jobs).map((j, i) => (
            <li key={j.id ?? i}>
              <JobResult job={j} words={j.id ? lastWords.get(j.id) : undefined} onShowLog={onShowLog} />
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

function JobResult({ job, words, onShowLog }: { job: Job; words?: string; onShowLog: (id: string) => void }) {
  const chips = jobChips(job);
  return (
    <Card
      className={cn(
        "flex h-full flex-col gap-2.5 border-l-4 p-4",
        job.status === "failed"
          ? "border-l-lane-failed"
          : job.status === "attention"
            ? "border-l-lane-needs"
            : job.status === "passed"
              ? "border-l-lane-removed"
              : "border-l-border",
      )}
    >
      <div className="flex items-start gap-2.5">
        <StatusIcon status={job.status} className="mt-0.5" />
        <div className="min-w-0 flex-1">
          <p className="truncate font-medium">{job.siteName ?? (job.kind === "watch" ? "New brokers" : "The web")}</p>
          <p className="truncate text-xs text-muted-foreground">
            {[job.kindLabel.charAt(0).toUpperCase() + job.kindLabel.slice(1), job.personName]
              .filter(Boolean)
              .join(" · ")}
          </p>
        </div>
      </div>
      {chips.length ? (
        <ul className="flex flex-wrap gap-1.5">
          {chips.map((c) => {
            const Icon = CHIP_ICON[c.kind];
            return (
              <li
                key={c.text}
                className={cn(
                  "inline-flex items-center gap-1 rounded-full border bg-muted/40 px-2 py-0.5 text-xs font-medium",
                  TONE[c.tone],
                )}
              >
                <Icon className="size-3" aria-hidden />
                {c.text}
              </li>
            );
          })}
        </ul>
      ) : null}
      {words ? (
        <blockquote className="line-clamp-2 border-l-2 pl-2 text-xs text-muted-foreground italic" title={words}>
          <span className="sr-only">The agent said: </span>
          {words}
        </blockquote>
      ) : null}
      {job.id ? (
        <Button variant="ghost" size="sm" className="mt-auto self-start" onClick={() => onShowLog(job.id!)}>
          <ScrollText aria-hidden />
          See what it did
        </Button>
      ) : null}
    </Card>
  );
}

/** The steps this run left for a person, each opening its card in place. */
function NeedsYou({ tasks }: { tasks: Task[] }) {
  const [opened, setOpened] = useState<string | null>(tasks.length === 1 ? tasks[0]!.id : null);
  return (
    <Card className="overflow-hidden border-lane-needs/40">
      <h3 className="flex items-center gap-2 border-b bg-lane-needs/5 px-4 py-3 font-semibold">
        <Hand className="size-4 text-lane-needs" aria-hidden />
        Waiting on you <span className="font-normal text-muted-foreground">({tasks.length})</span>
      </h3>
      <ul className="divide-y">
        {tasks.map((t) => (
          <li key={t.id}>
            {opened === t.id ? (
              <div className="p-3">
                <TaskCard task={t} showBrowser={false} />
              </div>
            ) : (
              <TaskRow task={t} onOpen={() => setOpened(t.id)} />
            )}
          </li>
        ))}
      </ul>
    </Card>
  );
}

function TaskRow({ task, onOpen }: { task: Task; onOpen: () => void }) {
  const { personName, broker } = useNames();
  return (
    <button
      type="button"
      onClick={onOpen}
      className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 text-left text-sm transition-colors hover:bg-muted/60"
    >
      <Badge className="border-lane-needs text-lane-needs">{TASK_KIND_LABEL[task.kind]}</Badge>
      <span className="font-medium">{personName(task.personId)}</span>
      {task.brokerSlug ? <span className="text-muted-foreground">{broker(task.brokerSlug)?.domain}</span> : null}
      <span className="ml-auto font-medium text-primary">Open</span>
    </button>
  );
}
