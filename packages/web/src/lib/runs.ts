import { CircleCheck, CircleDashed, CircleStop, CircleX, Contrast, LoaderCircle, TriangleAlert } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api, type JobStatus, type RunDetail, type RunStatus, type RunStep } from "./api";
import { JOB_KINDS } from "./tokens";

/** How each run or job state looks: an icon and words, so color is never the only sign. */
export const STATUS: Record<RunStatus | JobStatus, { label: string; icon: typeof CircleCheck; tone: string }> = {
  running: { label: "Running", icon: LoaderCircle, tone: "text-primary" },
  passed: { label: "Done", icon: CircleCheck, tone: "text-lane-removed" },
  attention: { label: "Needs a look", icon: TriangleAlert, tone: "text-lane-needs" },
  mixed: { label: "Mixed results", icon: Contrast, tone: "text-lane-needs" },
  failed: { label: "Failed", icon: CircleX, tone: "text-lane-failed" },
  stopped: { label: "Stopped", icon: CircleStop, tone: "text-muted-foreground" },
  interrupted: { label: "Cut off", icon: CircleStop, tone: "text-muted-foreground" },
  unfinished: { label: "Not finished", icon: CircleDashed, tone: "text-muted-foreground" },
  untracked: { label: "Not tracked", icon: CircleDashed, tone: "text-muted-foreground" },
};

/** "42s", "3m 05s", "1h 02m". */
export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

/** The time from start to end, or to now while it's still going. */
export const span = (start: string | null, end: string | null, now: number) =>
  start ? duration((end ? Date.parse(end) : now) - Date.parse(start)) : "—";

/** The current time, ticking every second while `live`, so elapsed times count up. */
export function useNow(live: boolean) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [live]);
  return live ? now : Date.now();
}

/**
 * A run's log, kept up to date: steps are fetched from the last one seen,
 * every two seconds while the run goes, and once more after it ends for the
 * steps written as it finished. Turning "Show details" on or off starts
 * over, since the same steps come back with more or less in them.
 */
export function useRunSteps(runId: string, running: boolean, reveal: boolean) {
  const key = `${runId}:${reveal}`;
  const [state, setState] = useState({ key: "", steps: [] as RunStep[], error: null as string | null, loaded: false });
  // Read at each poll, so the run ending stops the polling without starting over.
  const runningRef = useRef(running);
  runningRef.current = running;
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let after = 0;
    setState({ key, steps: [], error: null, loaded: false });
    const pull = async () => {
      const live = runningRef.current;
      try {
        for (let more = true; more && !cancelled; ) {
          const r = await api<{ steps: RunStep[]; more: boolean }>(
            `/runs/${encodeURIComponent(runId)}/steps?after=${after}${reveal ? "&reveal=1" : ""}`,
          );
          if (cancelled) return;
          if (r.steps.length) after = r.steps.at(-1)!.id;
          setState((s) => ({ key, steps: [...s.steps, ...r.steps], error: null, loaded: true }));
          more = r.more;
        }
      } catch (e) {
        if (!cancelled) setState((s) => ({ ...s, error: (e as Error).message, loaded: true }));
      }
      if (!cancelled && live) timer = setTimeout(pull, 2000);
    };
    pull();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [runId, reveal, key]);
  return state.key === key ? state : { key, steps: [] as RunStep[], error: null, loaded: false };
}

type RunJob = RunDetail["jobs"][number];
/** A job's name in the pipeline and its results: the site, or what it searched. */
export const jobTitle = (j: RunJob) =>
  j.siteName ?? (j.kind === "watch" ? "New brokers" : j.kind === "discover" ? "The web" : "A site");
/** "Scan · Jane". */
export const jobSubtitle = (j: RunJob) =>
  [j.kindLabel.charAt(0).toUpperCase() + j.kindLabel.slice(1), j.personName].filter(Boolean).join(" · ");

export type Node = {
  /** A job's id, or "setup" / "wrapup" for what the agent did before its first job and after its last. */
  id: string;
  title: string;
  subtitle: string;
  stage: string;
  status: JobStatus;
  startedAt: string | null;
  finishedAt: string | null;
};

/**
 * The run as a pipeline: Set up, then a stage per kind of job in the order
 * the agent reached them, then Wrap up. Set up and Wrap up appear only when
 * the log has steps for them.
 */
export function pipeline(run: RunDetail, steps: RunStep[]) {
  const jobOf = stepJobs(steps);
  const nullSteps = steps.filter((s) => !jobOf(s));
  const firstJob = steps.findIndex((s) => jobOf(s));
  const setup = firstJob < 0 ? nullSteps : steps.slice(0, firstJob);
  const wrapup = firstJob < 0 ? [] : steps.slice(firstJob).filter((s) => !jobOf(s));
  const stages: { name: string; nodes: Node[] }[] = [];
  const running = run.status === "running";
  if (setup.length || run.jobs.length === 0) {
    stages.push({
      name: "Set up",
      nodes: [
        {
          id: "setup",
          title: "Start the agent",
          subtitle: "Tools and instructions",
          stage: "Set up",
          status:
            run.jobs.length || !running
              ? run.status === "failed" && !run.jobs.length
                ? "failed"
                : "passed"
              : "running",
          startedAt: run.startedAt,
          finishedAt: run.jobs[0]?.startedAt ?? setup.at(-1)?.at ?? run.finishedAt,
        },
      ],
    });
  }
  for (const j of run.jobs) {
    const name = JOB_KINDS[j.kind === "confirm" ? "confirm_email" : j.kind] ?? "Other jobs";
    let stage = stages.find((s) => s.name === name);
    if (!stage) {
      stage = { name, nodes: [] };
      stages.push(stage);
    }
    stage.nodes.push({
      id: j.id ?? `job-${stage.nodes.length}`,
      title: jobTitle(j),
      subtitle: jobSubtitle(j),
      stage: name,
      status: j.status,
      startedAt: j.startedAt,
      finishedAt: j.finishedAt,
    });
  }
  if (wrapup.length) {
    const ended = !running;
    stages.push({
      name: "Wrap up",
      nodes: [
        {
          id: "wrapup",
          title: "Finish the run",
          subtitle: "Summary",
          stage: "Wrap up",
          status: ended
            ? run.status === "failed"
              ? "failed"
              : run.status === "stopped"
                ? "unfinished"
                : "passed"
            : "running",
          startedAt: wrapup[0]!.at,
          finishedAt: ended ? (run.finishedAt ?? wrapup.at(-1)!.at) : null,
        },
      ],
    });
  }
  return { stages, setup, wrapup, jobOf };
}

/**
 * Which job each step belongs to. A call to next_job is logged before the
 * job it hands out exists, so it goes with its answer: the new job, or Wrap
 * up when nothing was left.
 */
function stepJobs(steps: RunStep[]) {
  const answers = new Map<string, string | null>();
  for (const s of steps)
    if (s.kind === "tool_result" && s.tool === "next_job" && s.callId) answers.set(s.callId, s.jobId);
  return (s: RunStep): string | null =>
    s.kind === "tool_call" && s.tool === "next_job" && s.callId && answers.has(s.callId)
      ? (answers.get(s.callId) ?? null)
      : s.jobId;
}

/** A tool call with its result, or another kind of step on its own. */
export type LogEntry = { type: "step"; step: RunStep } | { type: "call"; call: RunStep; result: RunStep | null };

/** Pairs each tool call with its result, keeping the log's order. */
export function logEntries(steps: RunStep[]): LogEntry[] {
  const results = new Map<string, RunStep>();
  for (const s of steps) if (s.kind === "tool_result" && s.callId) results.set(s.callId, s);
  const calls = new Set(steps.filter((s) => s.kind === "tool_call" && s.callId).map((s) => s.callId));
  const out: LogEntry[] = [];
  for (const s of steps) {
    if (s.kind === "tool_call")
      out.push({ type: "call", call: s, result: (s.callId && results.get(s.callId)) || null });
    // A result whose call came in an earlier page still shows.
    else if (s.kind !== "tool_result" || !s.callId || !calls.has(s.callId)) out.push({ type: "step", step: s });
  }
  return out;
}
