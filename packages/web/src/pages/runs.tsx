import { Link, useParams } from "@tanstack/react-router";
import {
  ArrowDownToLine,
  Brain,
  ChevronRight,
  Coins,
  Eye,
  EyeOff,
  Info,
  LoaderCircle,
  MessageSquareText,
  StickyNote,
  Timer,
  Wrench,
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { LiveBrowser, useLiveBrowsers } from "../components/live-browser";
import { StatusIcon } from "../components/live-run";
import { Loading, Page } from "../components/page";
import { RunResults } from "../components/run-results";
import { TaskCard } from "../components/task-card";
import { Button } from "../components/ui/button";
import { Card } from "../components/ui/card";
import {
  type AgentInfo,
  api,
  type RunDetail,
  type RunStep,
  type RunSummary,
  type Task,
  useApi,
  useChange,
} from "../lib/api";
import { hasResults } from "../lib/run-results";
import { type LogEntry, logEntries, type Node, pipeline, STATUS, span, useNow, useRunSteps } from "../lib/runs";
import { useStickToBottom } from "../lib/stick-to-bottom";
import { compact } from "../lib/tokens";
import { cn, dateTime } from "../lib/utils";

/** The AI's name as Settings > AI agent shows it. */
function useProviderName() {
  const agent = useApi<AgentInfo>("/agent");
  return (id: string) => agent.data?.providers.find((p) => p.id === id)?.name ?? id;
}

const tokensOf = (r: RunSummary) => r.tokens.input + r.tokens.output;

/* The list ---------------------------------------------------------------- */

export function RunsPage() {
  const runs = useApi<RunSummary[]>("/runs", { refetchInterval: 5_000 });
  const providerName = useProviderName();
  const live = Boolean(runs.data?.some((r) => r.status === "running"));
  const now = useNow(live);
  return (
    <Page
      title="Runs"
      intro="Each time the agent works through due jobs, it shows up here, like a pipeline: every job it took, how it went, and a live log of what the AI thought and did."
    >
      {!runs.data ? (
        <Loading error={runs.error} />
      ) : runs.data.length === 0 ? (
        <Card className="p-6 text-sm text-muted-foreground">
          No runs yet. The scheduler starts one when jobs are due and an AI is set up under Settings.
        </Card>
      ) : (
        <Card className="divide-y overflow-hidden">
          {runs.data.map((r) => (
            <Link
              key={r.id}
              to="/runs/$runId"
              params={{ runId: r.id }}
              className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 transition-colors hover:bg-muted/60 focus-visible:bg-muted/60"
            >
              <StatusIcon status={r.status} className="size-5" />
              <div className="min-w-48 flex-1">
                <p className="font-medium">
                  Run #{r.number} <span className="font-normal text-muted-foreground">· {STATUS[r.status].label}</span>
                </p>
                <p className="text-xs text-muted-foreground">
                  {providerName(r.provider)}
                  {r.model ? ` · ${r.model}` : ""} · {dateTime(r.startedAt)}
                </p>
              </div>
              <JobDots run={r} />
              <span className="flex w-24 items-center gap-1.5 text-sm tabular-nums text-muted-foreground">
                <Timer className="size-3.5" aria-hidden />
                <span className="sr-only">Took </span>
                {span(r.startedAt, r.finishedAt, now)}
              </span>
              <span className="flex w-32 items-center gap-1.5 text-sm whitespace-nowrap tabular-nums text-muted-foreground">
                <Coins className="size-3.5" aria-hidden />
                {r.tokens.reported || tokensOf(r) ? `${compact(tokensOf(r))} tokens` : "not counted"}
              </span>
              <ChevronRight className="size-4 text-muted-foreground" aria-hidden />
            </Link>
          ))}
        </Card>
      )}
    </Page>
  );
}

/** One small square per job, colored and labeled by how it went. */
function JobDots({ run }: { run: RunSummary }) {
  const tally = new Map<keyof typeof STATUS, number>();
  for (const j of run.jobs) tally.set(j.status, (tally.get(j.status) ?? 0) + 1);
  return (
    <span className="flex min-w-32 items-center gap-1" title={`${run.jobs.length} jobs`}>
      <span className="sr-only">
        {run.jobs.length} jobs: {[...tally].map(([s, n]) => `${n} ${STATUS[s].label.toLowerCase()}`).join(", ")}
      </span>
      {run.jobs.slice(0, 12).map((j, i) => (
        <StatusIcon key={j.id ?? i} status={j.status} className="size-3.5" />
      ))}
      {run.jobs.length > 12 ? <span className="text-xs text-muted-foreground">+{run.jobs.length - 12}</span> : null}
      {run.jobs.length === 0 ? <span className="text-xs text-muted-foreground">no jobs</span> : null}
    </span>
  );
}

/* One run ----------------------------------------------------------------- */

export function RunPage() {
  const { runId } = useParams({ from: "/runs/$runId" });
  const [polling, setPolling] = useState(true);
  const run = useApi<RunDetail>(`/runs/${encodeURIComponent(runId)}`, { refetchInterval: polling ? 3_000 : undefined });
  useEffect(() => setPolling(run.data ? run.data.status === "running" : true), [run.data]);
  if (!run.data) {
    return (
      <Page title="Run">
        <Loading error={run.error} />
      </Page>
    );
  }
  return <RunView run={run.data} />;
}

function RunView({ run }: { run: RunDetail }) {
  const running = run.status === "running";
  const now = useNow(running);
  const providerName = useProviderName();
  const [reveal, setReveal] = useState(false);
  const log = useRunSteps(run.id, running, reveal);
  const { stages, setup, wrapup, jobOf } = useMemo(() => pipeline(run, log.steps), [run, log.steps]);
  const nodes = stages.flatMap((s) => s.nodes);
  const [picked, setPicked] = useState<string | null>(null);
  // Until a person picks one: the job going now, else the first that needs a look, else the first.
  const auto =
    nodes.find((n) => n.status === "running" && n.id !== "setup") ??
    nodes.find((n) => n.status === "failed" || n.status === "attention") ??
    nodes.at(-1);
  const selected = nodes.find((n) => n.id === picked) ?? auto;
  const steps = !selected
    ? []
    : selected.id === "setup"
      ? setup
      : selected.id === "wrapup"
        ? wrapup
        : log.steps.filter((s) => jobOf(s) === selected.id);
  const stop = useChange(() => api(`/runs/${encodeURIComponent(run.id)}/stop`, { method: "POST" }));
  const tasks = useApi<Task[]>(running ? null : "/tasks?links=1");
  // Each job's one-line result: the AI's last words before it reported the job, as the playbooks ask.
  // Only from the blanked log: "Show details" opens the log, not the results above it.
  const lastWords = useMemo(() => {
    const m = new Map<string, string>();
    if (reveal) return m;
    const reported = new Set<string>();
    for (const s of log.steps) {
      const job = jobOf(s);
      if (!job || reported.has(job)) continue;
      if (s.kind === "tool_call" && s.tool === "report_job") reported.add(job);
      else if (s.kind === "message" && s.body?.trim()) m.set(job, s.body.trim());
    }
    return m;
  }, [log.steps, jobOf, reveal]);
  const logRef = useRef<HTMLDivElement>(null);
  const showLog = (id: string) => {
    setPicked(id);
    requestAnimationFrame(() => logRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }));
  };
  const done = run.jobs.filter((j) => j.finishedAt).length;

  return (
    <Page
      title={`Run #${run.number}`}
      intro={
        <span className="inline-flex flex-wrap items-center gap-2">
          <StatusIcon status={run.status} />
          <span>{STATUS[run.status].label}</span>
          <span aria-hidden>·</span>
          <span>
            {providerName(run.provider)}
            {run.model ? ` (${run.model})` : ""}
          </span>
          <span aria-hidden>·</span>
          <Link to="/runs" className="underline underline-offset-4">
            All runs
          </Link>
        </span>
      }
      actions={
        run.canStop ? (
          <Button variant="destructive" onClick={() => stop.mutate(undefined)} disabled={stop.isPending}>
            {stop.isPending ? "Stopping…" : "Stop run"}
          </Button>
        ) : null
      }
    >
      {stop.error ? (
        <p role="alert" className="text-sm text-destructive">
          {stop.error.message}
        </p>
      ) : null}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Fact label="Started" value={dateTime(run.startedAt)} />
        <Fact label={running ? "Running for" : "Took"} value={span(run.startedAt, run.finishedAt, now)} />
        <Fact label="Jobs finished" value={`${done} of ${run.jobs.length}${running ? " so far" : ""}`} />
        <Fact
          label={running ? "Tokens so far" : "Tokens"}
          value={
            run.tokens.input + run.tokens.output
              ? `${compact(run.tokens.input + run.tokens.output)}${run.costUsd !== null ? ` · $${run.costUsd.toFixed(2)}` : ""}`
              : running
                ? "Counting…"
                : "Not reported"
          }
        />
      </div>

      {!running && hasResults(run) ? (
        <RunResults run={run} tasks={tasks.data ?? []} lastWords={lastWords} onShowLog={showLog} />
      ) : null}

      <Card className="overflow-x-auto p-4">
        <h2 className={running ? "sr-only" : "mb-3 font-semibold"}>Pipeline</h2>
        <ol className="flex min-w-max items-stretch gap-0">
          {stages.map((stage, i) => (
            <li key={stage.name} className="flex items-stretch">
              {i > 0 ? <span aria-hidden className="mt-11 h-px w-8 self-start bg-border" /> : null}
              <div className="flex w-60 flex-col gap-2">
                <p className="px-1 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                  {stage.name}
                  <span className="ml-1 font-normal normal-case">({stage.nodes.length})</span>
                </p>
                <ul className="flex flex-col gap-2">
                  {stage.nodes.map((n) => (
                    <li key={n.id}>
                      <NodeCard node={n} now={now} selected={selected?.id === n.id} onPick={() => setPicked(n.id)} />
                    </li>
                  ))}
                </ul>
              </div>
            </li>
          ))}
        </ol>
      </Card>

      {running ? <RunBrowser run={run.id} /> : null}

      {selected ? (
        <div ref={logRef} className="scroll-mt-4">
          <LogPanel
            node={selected}
            steps={steps}
            loaded={log.loaded}
            error={log.error}
            live={running && selected.status === "running"}
            reveal={reveal}
            onReveal={() => setReveal((r) => !r)}
            now={now}
          />
        </div>
      ) : null}
    </Page>
  );
}

/** The run's browser, live, while the run goes. */
function RunBrowser({ run }: { run: string }) {
  const live = useLiveBrowsers();
  const b = live.data?.find((x) => x.kind === "run" && x.run === run);
  // The agent stuck on a bot check and waiting for a person: answered right here.
  const tasks = useApi<Task[]>("/tasks", { refetchInterval: 3_000 });
  const waiting = tasks.data?.find((t) => t.kind === "take_over" && t.runId === run && !t.doneAt);
  return (
    <section aria-labelledby="run-browser" className="flex flex-col gap-2">
      <h2 id="run-browser" className="font-semibold">
        The agent's browser
      </h2>
      {waiting ? <TaskCard task={waiting} showBrowser={false} /> : null}
      <p className="text-sm text-muted-foreground">
        What the agent sees, live. If a site asks you to prove you're human, click into the page and do it; the browser
        keeps the cookie, so later runs get through too.
      </p>
      {b ? (
        <LiveBrowser id={b.id} label="The agent's browser" />
      ) : (
        <p className="text-sm text-muted-foreground">The browser opens when the agent visits its first site.</p>
      )}
    </section>
  );
}

function Fact({ label, value }: { label: string; value: ReactNode }) {
  return (
    <Card className="px-4 py-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="mt-0.5 font-semibold tabular-nums">{value}</p>
    </Card>
  );
}

function NodeCard({ node, now, selected, onPick }: { node: Node; now: number; selected: boolean; onPick: () => void }) {
  return (
    <button
      type="button"
      onClick={onPick}
      aria-pressed={selected}
      className={cn(
        "flex w-full items-center gap-2.5 rounded-lg border bg-card px-3 py-2 text-left shadow-xs transition-colors hover:bg-muted/60",
        selected && "border-primary ring-2 ring-primary/30",
      )}
    >
      <StatusIcon status={node.status} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium">{node.title}</span>
        <span className="block truncate text-xs text-muted-foreground">{node.subtitle}</span>
      </span>
      <span className="text-xs tabular-nums text-muted-foreground">
        {node.startedAt ? span(node.startedAt, node.finishedAt, now) : ""}
      </span>
    </button>
  );
}

/* The log ----------------------------------------------------------------- */

function LogPanel({
  node,
  steps,
  loaded,
  error,
  live,
  reveal,
  onReveal,
  now,
}: {
  node: Node;
  steps: RunStep[];
  loaded: boolean;
  error: string | null;
  live: boolean;
  reveal: boolean;
  onReveal: () => void;
  now: number;
}) {
  const entries = useMemo(() => logEntries(steps), [steps]);
  // While the job runs, keep the newest step in view inside the log, without moving the page.
  const { ref: box, follow, setFollow, onScroll } = useStickToBottom<HTMLDivElement>(entries, live);
  const start = steps[0] ? Date.parse(steps[0].at) : 0;
  return (
    <Card className="overflow-hidden">
      <header className="flex flex-wrap items-center gap-3 border-b px-4 py-3">
        <StatusIcon status={node.status} />
        <h2 className="font-semibold">
          {node.title} <span className="font-normal text-muted-foreground">· {node.subtitle}</span>
        </h2>
        <span className="text-sm tabular-nums text-muted-foreground">
          {node.startedAt ? span(node.startedAt, node.finishedAt, now) : ""}
        </span>
        <span className="ml-auto flex items-center gap-2">
          {live ? (
            <Button
              variant={follow ? "outline" : "ghost"}
              size="sm"
              aria-pressed={follow}
              onClick={() => setFollow((f) => !f)}
            >
              <ArrowDownToLine aria-hidden />
              Follow
            </Button>
          ) : null}
          <Button variant="outline" size="sm" aria-pressed={reveal} onClick={onReveal}>
            {reveal ? <EyeOff aria-hidden /> : <Eye aria-hidden />}
            {reveal ? "Hide details" : "Show details"}
          </Button>
        </span>
      </header>
      {!reveal ? (
        <p className="flex items-start gap-2 border-b bg-muted/40 px-4 py-2 text-xs text-muted-foreground">
          <Info className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          Details you have on file are blanked out, and what tools sent back is hidden. Show details to see everything;
          that's noted in Activity.
        </p>
      ) : null}
      <div
        ref={box}
        onScroll={onScroll}
        className="max-h-[36rem] overflow-y-auto bg-muted/20 py-2 font-mono text-[13px]"
        role="log"
        aria-live="off"
      >
        {error ? (
          <p role="alert" className="px-4 py-2 text-destructive">
            Couldn't load the log: {error}
          </p>
        ) : !loaded ? (
          <p className="px-4 py-2 text-muted-foreground">Loading…</p>
        ) : entries.length === 0 ? (
          <p className="px-4 py-2 text-muted-foreground">
            {live
              ? "Waiting for the first step…"
              : "Nothing was logged for this step. Runs before run logs, and runs on your computer, have no log."}
          </p>
        ) : (
          entries.map((e) => <LogLine key={e.type === "call" ? e.call.id : e.step.id} entry={e} start={start} />)
        )}
        {live ? (
          <p className="flex items-center gap-2 px-4 py-1.5 text-muted-foreground">
            <LoaderCircle className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden />
            Working…
          </p>
        ) : null}
      </div>
    </Card>
  );
}

/** "+1:05" from the log's first step. */
const offset = (at: string, start: number) => {
  const s = Math.max(0, Math.round((Date.parse(at) - start) / 1000));
  return `+${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

const KIND_ICON = {
  thinking: Brain,
  message: MessageSquareText,
  note: StickyNote,
  tool_call: Wrench,
  tool_result: Wrench,
};

function LogLine({ entry, start }: { entry: LogEntry; start: number }) {
  const step = entry.type === "call" ? entry.call : entry.step;
  const result = entry.type === "call" ? entry.result : null;
  const [open, setOpen] = useState(false);
  const Icon = KIND_ICON[step.kind];
  const pending = entry.type === "call" && !result;
  const failed = result?.isError || (entry.type === "step" && step.isError);
  const time = (
    <span className="w-14 shrink-0 text-right text-xs leading-5 tabular-nums text-muted-foreground">
      {offset(step.at, start)}
    </span>
  );

  if (step.kind === "thinking" || step.kind === "message") {
    return (
      <div className="flex gap-3 px-4 py-1">
        {time}
        <Icon
          className={cn("mt-0.5 size-4 shrink-0", step.kind === "thinking" ? "text-muted-foreground" : "text-primary")}
          aria-hidden
        />
        <div className="min-w-0 flex-1">
          <span className="sr-only">{step.kind === "thinking" ? "Thinking: " : "The AI said: "}</span>
          <p
            className={cn(
              "font-sans whitespace-pre-wrap break-words",
              step.kind === "thinking" && "text-muted-foreground italic",
              !open && "line-clamp-4",
            )}
          >
            {step.body}
          </p>
          {(step.body?.split("\n").length ?? 0) > 4 || (step.body?.length ?? 0) > 400 ? (
            <button
              type="button"
              className="font-sans text-xs text-primary underline underline-offset-4"
              onClick={() => setOpen((o) => !o)}
            >
              {open ? "Show less" : "Show all"}
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  if (step.kind === "note") {
    return (
      <div className="flex gap-3 px-4 py-1">
        {time}
        <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
        <div className="min-w-0 flex-1 font-sans font-medium">
          {step.summary}
          {step.body ? (
            <pre className="mt-1 font-mono text-xs font-normal whitespace-pre-wrap text-muted-foreground">
              {step.body}
            </pre>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div className="px-4 py-0.5">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="flex w-full items-center gap-3 rounded-md py-0.5 text-left hover:bg-muted/60"
      >
        {time}
        <ChevronRight
          className={cn("size-4 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")}
          aria-hidden
        />
        {pending ? (
          <LoaderCircle
            className="size-4 shrink-0 animate-spin text-primary motion-reduce:animate-none"
            aria-label="Running"
          />
        ) : (
          <StatusIcon status={failed ? "failed" : "passed"} />
        )}
        <span className="min-w-0 flex-1 truncate font-sans">{step.summary}</span>
        {step.tool ? (
          <span className="hidden shrink-0 text-xs text-muted-foreground sm:inline">{step.tool}</span>
        ) : null}
        {result ? (
          <span className="w-12 shrink-0 text-right text-xs tabular-nums text-muted-foreground">
            {span(step.at, result.at, 0)}
          </span>
        ) : null}
      </button>
      {open ? (
        <div className="mt-1 mb-2 ml-[6.5rem] flex flex-col gap-2">
          {entry.type === "call" ? <Block label="Input" text={step.body} /> : null}
          {result || entry.type === "step" ? (
            <Block label={failed ? "Error" : "Result"} text={(result ?? step).body} hidden={(result ?? step).hidden} />
          ) : (
            <p className="font-sans text-xs text-muted-foreground">Waiting for the result…</p>
          )}
        </div>
      ) : null}
    </div>
  );
}

function Block({ label, text, hidden }: { label: string; text: string | null; hidden?: boolean }) {
  return (
    <div>
      <p className="mb-0.5 font-sans text-xs font-semibold text-muted-foreground">{label}</p>
      {hidden ? (
        <p className="font-sans text-xs text-muted-foreground">Hidden. Show details to see what came back.</p>
      ) : (
        <pre className="max-h-72 overflow-auto rounded-md border bg-card p-2 text-xs whitespace-pre-wrap break-words">
          {text || "(nothing)"}
        </pre>
      )}
    </div>
  );
}
