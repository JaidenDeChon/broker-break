import { CircleAlert, CircleCheck, Info, Loader2, Play } from "lucide-react";
import { useState } from "react";
import { api, type CheckState, type Status, useApi, useChange } from "../lib/api";
import { checkLine } from "../lib/check-now";
import { cn } from "../lib/utils";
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

/**
 * A full-width line under the page header: where the pressed check stands,
 * or, while sites blocking this connection have agents paused, that pause and
 * Run anyway.
 */
export function CheckNowStatus({ check }: { check: CheckNow }) {
  // While an agent run is going, the live run banner already says so.
  const current = useApi<Status["currentRun"]>(check.pressed ? "/runs/current" : null);
  const status = useApi<Status>("/status", { refetchInterval: 30_000 });
  const line = checkLine({
    error: check.error?.message,
    starting: check.start.isPending,
    startReason: check.start.data?.reason,
    pressed: check.pressed,
    busy: check.busy,
    ended: check.ended,
    last: check.last,
    runLive: Boolean(current.data),
    paused: status.data?.connectionPaused,
  });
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
        {check.last?.problems?.map((p) => (
          <span key={p} className="mt-1 block text-lane-needs">
            {p}
          </span>
        ))}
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
