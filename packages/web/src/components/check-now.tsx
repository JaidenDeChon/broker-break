import { CircleAlert, CircleCheck, Info, Loader2, Play } from "lucide-react";
import { useState } from "react";
import { api, type CheckState, type Status, useApi, useChange } from "../lib/api";
import { cn, dateTime } from "../lib/utils";
import { Button } from "./ui/button";

/** How often a pressed check is followed until its tick ends. */
const FOLLOW_EVERY_MS = 2_000;

type Started = { started: boolean; reason?: string };

/**
 * "Check now": starts a scheduler tick, then follows it until it ends and says
 * what it came to. A tick with nothing due, or one the agent couldn't run,
 * says so instead of looking like a run started.
 */
export function useCheckNow() {
  // When the press was answered; the check's state only counts once fetched after it.
  const [answeredAt, setAnsweredAt] = useState<number | null>(null);
  const start = useChange((runAnyway: boolean) =>
    api<Started>("/scheduler/run", { method: "POST", body: runAnyway ? { resumeConnection: true } : undefined }),
  );
  const pressed = answeredAt !== null && start.data?.reason !== "stopped";
  const check = useApi<CheckState>(pressed ? "/scheduler/check" : null, {
    // Until the tick has ended; a long agent run is followed the whole way, so its outcome shows when it's done.
    refetchInterval: (q) =>
      answeredAt !== null && (q.state.dataUpdatedAt < answeredAt || q.state.data?.runningSince)
        ? FOLLOW_EVERY_MS
        : false,
  });
  const fresh = pressed && check.dataUpdatedAt >= answeredAt;
  const ended = fresh && !check.data?.runningSince;
  return {
    /** With runAnyway, a person lifts the pause that sites blocking this connection put on agents. */
    press: (runAnyway = false) => {
      setAnsweredAt(null);
      start.mutate(runAnyway, { onSuccess: () => setAnsweredAt(Date.now()) });
    },
    busy: start.isPending || (pressed && !ended),
    start,
    pressed,
    ended,
    /** Set once the tick has ended. */
    last: ended ? check.data?.last : undefined,
    error: start.error ?? check.error,
  };
}

type CheckNow = ReturnType<typeof useCheckNow>;

export function CheckNowButton({ check }: { check: CheckNow }) {
  return (
    <Button onClick={() => check.press()} disabled={check.busy}>
      {check.busy ? <Loader2 aria-hidden className="animate-spin" /> : <Play aria-hidden />} Check now
    </Button>
  );
}

const TONES = {
  working: { icon: Loader2, className: "border-primary/40 bg-primary-soft", iconClass: "animate-spin text-primary" },
  ran: { icon: CircleCheck, className: "bg-card", iconClass: "text-primary" },
  idle: { icon: Info, className: "bg-card", iconClass: "text-muted-foreground" },
  problem: { icon: CircleAlert, className: "border-destructive/50 bg-card", iconClass: "text-destructive" },
} as const;

/** Shown whenever agents are paused, with or without a pressed check: Run anyway is always there. */
function pausedText(paused: NonNullable<Status["connectionPaused"]>) {
  const test = paused.test ? "the next check" : dateTime(paused.nextTestAt);
  return `Agents are paused: several sites in a row blocked this internet connection. One site is tried as a test at ${test}. The notice under Waiting on you says what helps.`;
}

/**
 * A full-width line under the page header: where the pressed check stands,
 * or, while sites blocking this connection have agents paused, that pause and
 * Run anyway.
 */
export function CheckNowStatus({ check }: { check: CheckNow }) {
  // While an agent run is going, the live run banner already says so.
  const current = useApi<Status["currentRun"]>(check.pressed ? "/runs/current" : null);
  const paused = useApi<Status>("/status", { refetchInterval: 30_000 }).data?.connectionPaused;
  let line: { tone: keyof typeof TONES; text: string; runAnyway?: boolean } | null = null;
  if (check.error) line = { tone: "problem", text: `Couldn't check: ${check.error.message}` };
  else if (check.start.isPending) line = { tone: "working", text: "Starting a check…" };
  else if (check.start.data?.reason === "stopped") {
    line = { tone: "problem", text: "The scheduler has stopped. Restart Broker Break to check again." };
  } else if (paused && !check.busy) {
    // Says the same as a check that ended on the pause, and stays after a reload.
    line = { tone: "problem", text: pausedText(paused), runAnyway: true };
  } else if (check.ended) {
    line = check.last
      ? { tone: check.last.outcome.kind, text: check.last.outcome.message }
      : { tone: "idle", text: "The check finished." };
  } else if (check.pressed && !current.data) {
    line = {
      tone: "working",
      text:
        check.start.data?.reason === "already_running"
          ? "A check was already going. Waiting for it to see what's due…"
          : "Checking mail and what's due…",
    };
  }
  if (!line) return null;
  const tone = TONES[line.tone];
  const Icon = tone.icon;
  return (
    <div
      role={line.tone === "problem" ? "alert" : "status"}
      className={cn("flex flex-wrap items-start gap-3 rounded-xl border px-4 py-3 text-sm shadow-xs", tone.className)}
    >
      <Icon aria-hidden className={cn("mt-0.5 size-4 shrink-0", tone.iconClass)} />
      <span className="min-w-0 flex-1 basis-64">
        {line.text}
        {line.runAnyway ? (
          <span className="mt-1 block text-xs text-muted-foreground">
            Run anyway lifts the pause and starts a run now. If sites still block this connection, agents pause again.
          </span>
        ) : null}
      </span>
      {line.runAnyway ? (
        <Button size="sm" variant="outline" className="ml-7 sm:ml-0" onClick={() => check.press(true)}>
          <Play aria-hidden /> Run anyway
        </Button>
      ) : null}
    </div>
  );
}
