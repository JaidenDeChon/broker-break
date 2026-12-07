import { Link } from "@tanstack/react-router";
import { ChevronRight } from "lucide-react";
import { type Status, useApi } from "../lib/api";
import { STATUS, span, useNow } from "../lib/runs";
import { cn } from "../lib/utils";

/** A state's icon and words. The icon spins while something runs, unless motion is reduced. */
export function StatusIcon({ status, className }: { status: keyof typeof STATUS; className?: string }) {
  const s = STATUS[status];
  const Icon = s.icon;
  return (
    <Icon
      role="img"
      aria-label={s.label}
      className={cn(
        "size-4 shrink-0",
        s.tone,
        status === "running" && "animate-spin motion-reduce:animate-none",
        className,
      )}
    />
  );
}

/** A slim bar while a run goes, linking to it: what it's on and how long it's been going. */
export function LiveRunBanner() {
  const run = useApi<Status["currentRun"]>("/runs/current", { refetchInterval: 10_000 });
  const r = run.data;
  const now = useNow(Boolean(r));
  if (!r) return null;
  const current = r.jobs.find((j) => j.status === "running");
  const done = r.jobs.filter((j) => j.finishedAt).length;
  return (
    <Link
      to="/runs/$runId"
      params={{ runId: r.id }}
      className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-primary/40 bg-primary-soft px-4 py-3 text-sm shadow-xs transition-colors hover:bg-primary-soft/70"
    >
      <StatusIcon status="running" />
      <span className="font-semibold">Run #{r.number} in progress</span>
      <span className="text-muted-foreground">
        {current
          ? `On ${current.kindLabel}${current.siteName ? ` at ${current.siteName}` : ""}${current.personName ? ` for ${current.personName}` : ""}`
          : "Starting up"}
        {" · "}
        {done} done · {span(r.startedAt, null, now)}
      </span>
      <span className="ml-auto flex items-center gap-1 font-medium text-primary">
        Watch it live <ChevronRight className="size-4" aria-hidden />
      </span>
    </Link>
  );
}
