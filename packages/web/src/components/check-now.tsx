import { CircleAlert, CircleCheck, Info, Loader2, Play } from "lucide-react";
import { useState } from "react";
import { api, type CheckState, type Status, useApi, useChange } from "../lib/api";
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
  const start = useChange(() => api<Started>("/scheduler/run", { method: "POST" }));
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
    press: () => {
      setAnsweredAt(null);
      start.mutate(undefined, { onSuccess: () => setAnsweredAt(Date.now()) });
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
    <Button onClick={check.press} disabled={check.busy}>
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

/** A full-width line under the page header with where the pressed check stands. */
export function CheckNowStatus({ check }: { check: CheckNow }) {
  // While an agent run is going, the live run banner already says so.
  const current = useApi<Status["currentRun"]>(check.pressed ? "/runs/current" : null);
  let line: { tone: keyof typeof TONES; text: string } | null = null;
  if (check.error) line = { tone: "problem", text: `Couldn't check: ${check.error.message}` };
  else if (check.start.isPending) line = { tone: "working", text: "Starting a check…" };
  else if (check.start.data?.reason === "stopped") {
    line = { tone: "problem", text: "The scheduler has stopped. Restart Broker Break to check again." };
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
      className={cn("flex items-start gap-3 rounded-xl border px-4 py-3 text-sm shadow-xs", tone.className)}
    >
      <Icon aria-hidden className={cn("mt-0.5 size-4 shrink-0", tone.iconClass)} />
      <span>{line.text}</span>
    </div>
  );
}
