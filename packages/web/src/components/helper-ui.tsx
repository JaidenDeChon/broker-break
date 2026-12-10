import { Link } from "@tanstack/react-router";
import { CheckCircle2, Loader2, XCircle } from "lucide-react";
import type { ReactNode } from "react";
import { type HelperJob, type HelperStatus, useApi } from "../lib/api";

/**
 * Shared pieces for buttons that need the Broker Break helper on the
 * computer (Settings > Updates sets it up): its status, a note when it isn't
 * running, and a job's progress and output.
 */

export const helperBusy = (job: HelperJob | null | undefined) => job?.state === "queued" || job?.state === "running";

/** The helper's status, asked often while it's working on something. */
export function useHelper() {
  const helper = useApi<HelperStatus>("/helper", { refetchInterval: 3_000 });
  return helper;
}

/** In place of a button that needs the helper, when it isn't running. */
export function NeedsHelper({ what }: { what: string }) {
  return (
    <p className="text-sm text-muted-foreground">
      {what} needs the Broker Break helper on the computer Broker Break runs on, and it isn't running.{" "}
      <Link to="/settings" hash="updates" className="text-primary underline">
        Set it up under Settings &gt; Updates
      </Link>
      ; it takes a minute, once.
    </p>
  );
}

const day = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

/** A helper job: what it's doing now, how it ended, and what it printed. */
export function HelperJobView({
  job,
  working,
  done,
  failed,
  showLog = false,
}: {
  job: HelperJob;
  /** Shown while it runs, given the step it's on (lines starting "==> "). */
  working: (step: string | undefined) => ReactNode;
  done: ReactNode;
  failed: ReactNode;
  /** Open the output even when it worked (for logs). */
  showLog?: boolean;
}) {
  const lines = job.log.trim().split("\n");
  const step = [...lines]
    .reverse()
    .find((l) => l.startsWith("==> "))
    ?.slice(4);
  return (
    // Polite, so each new step is read out without interrupting.
    <section aria-live="polite" className="flex flex-col gap-2 rounded-lg border p-3">
      {helperBusy(job) ? (
        <p className="flex items-center gap-2 font-medium">
          <Loader2 aria-hidden className="size-5 animate-spin" />
          {job.state === "queued" ? "Asking the helper…" : working(step)}
        </p>
      ) : job.state === "done" ? (
        <p className="flex items-center gap-2 font-medium">
          <CheckCircle2 aria-hidden className="size-5 text-lane-removed" />
          {done}{" "}
          {job.finishedAt ? <span className="font-normal text-muted-foreground">{day(job.finishedAt)}</span> : null}
        </p>
      ) : (
        <p className="flex items-center gap-2 font-medium text-destructive">
          <XCircle aria-hidden className="size-5" />
          {failed}
        </p>
      )}
      {job.log.trim() ? (
        <details open={showLog || job.state === "failed"}>
          <summary className="cursor-pointer text-sm text-muted-foreground">Details</summary>
          <pre className="mt-2 max-h-80 overflow-auto whitespace-pre-wrap rounded-md bg-muted p-2 font-mono text-xs">
            {lines.slice(-300).join("\n")}
          </pre>
        </details>
      ) : null}
    </section>
  );
}
