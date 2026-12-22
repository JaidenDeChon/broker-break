import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { CheckCircle2, Loader2, XCircle } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { type HelperJob, type HelperStatus, useApi, useChange } from "../lib/api";
import { useStickToBottom } from "../lib/stick-to-bottom";

/**
 * Shared pieces for buttons that need the Broker Break helper on the
 * computer (Settings > Updates sets it up): its status, a note when it isn't
 * running, and a job's progress and output.
 */

export const helperBusy = (job: HelperJob | null | undefined) => job?.state === "queued" || job?.state === "running";

/** The reason a helper job stopped, as the installer and scripts print it ("Error: …"), if they said one. */
export function jobError(log: string): string | null {
  const line = log
    .split("\n")
    .reverse()
    .find((l) => l.startsWith("Error: "));
  return line ? line.slice("Error: ".length).trim() : null;
}

/** The helper is busy with an agent run: running the agent itself, or Chrome for one. */
export const helperInRun = (helper: HelperStatus) =>
  (helper.job?.action === "agent-run" || helper.job?.action === "browser") && helperBusy(helper.job);

/** The helper's status, asked often while it's working on something. */
export function useHelper() {
  const helper = useApi<HelperStatus>("/helper", { refetchInterval: 3_000 });
  return helper;
}

/**
 * A card's own helper jobs: start one with `run`, and `job` is it while it's
 * the newest. The id is kept for the browser tab, so the result still shows
 * after the restart many jobs cause signs you out and back in. When the job
 * ends, everything is read again, since it may have changed settings.
 */
export function useHelperJob<V>(card: string, start: (vars: V) => Promise<HelperJob>) {
  const helper = useHelper();
  const client = useQueryClient();
  const key = `broker-break:helper-job:${card}`;
  const [mine, setMine] = useState(() => sessionStorage.getItem(key));
  const run = useChange((vars: V) =>
    start(vars).then((j) => {
      sessionStorage.setItem(key, j.id);
      setMine(j.id);
      return j;
    }),
  );
  const newest = helper.data?.job;
  const job = newest && newest.id === mine ? newest : null;
  const ended = job ? !helperBusy(job) : false;
  useEffect(() => {
    if (ended) void client.invalidateQueries({ queryKey: ["api"] });
  }, [ended, client]);
  const ready = Boolean(helper.data?.connected && !helper.data.outdated && !helperBusy(newest));
  return { helper, job, run, ready };
}

/**
 * Why a card's helper buttons are off, if they are: no helper, an old one,
 * or the helper busy running the agent. Nothing otherwise.
 */
export function HelperNote({ helper, what }: { helper: HelperStatus; what: string }) {
  if (!helper.connected) return <NeedsHelper what={what} />;
  if (helper.outdated) {
    return (
      <p className="text-sm text-muted-foreground">
        {what} needs the newer Broker Break helper.{" "}
        <Link to="/settings" hash="updates" className="text-primary underline">
          Update once under Settings &gt; Updates
        </Link>{" "}
        and it comes with it.
      </p>
    );
  }
  if (helperInRun(helper)) {
    return (
      <p className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 aria-hidden className="size-4 animate-spin" />{" "}
        {helper.job?.action === "browser"
          ? "The helper has Chrome open for a run on this computer."
          : "The helper is running the agent on this computer."}{" "}
        These come back when the run ends.
      </p>
    );
  }
  return null;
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
  const shown = lines.slice(-300).join("\n");
  // Opens at the newest output and keeps it in view, unless you've scrolled up to read.
  const log = useStickToBottom<HTMLPreElement>(shown);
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
        <details open={showLog || job.state === "failed"} onToggle={(e) => e.currentTarget.open && log.resume()}>
          <summary className="cursor-pointer text-sm text-muted-foreground">Details</summary>
          <pre
            ref={log.ref}
            onScroll={log.onScroll}
            className="mt-2 max-h-80 overflow-auto whitespace-pre-wrap rounded-md bg-muted p-2 font-mono text-xs"
          >
            {shown}
          </pre>
        </details>
      ) : null}
    </section>
  );
}
