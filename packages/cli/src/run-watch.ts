import type { RunOutcome } from "@broker-break/core";

/** Why a run was ended before its agent finished. */
export type EndReason = Exclude<RunOutcome, "ok" | "error">;

/** How long a stopped process gets to close what it opened before it's killed. */
const STOP_GRACE_MS = 10_000;
/** How long after a process ended its output may still arrive. A child it left behind can hold it open for good. */
const DRAIN_MS = 5_000;

/**
 * Watches one run and ends it, whatever it's waiting for: at its time limit,
 * when nothing has happened for `stuckMs` (`active` says something did), or
 * when someone calls `end`. The first reason stands.
 */
export function watchRun(opts: { limitMs: number; stuckMs: number }) {
  const stop = new AbortController();
  let reason: EndReason | null = null;
  const end = (why: EndReason) => {
    if (reason) return;
    reason = why;
    done();
    stop.abort();
  };
  const limit = setTimeout(() => end("timeout"), opts.limitMs);
  const waitForStuck = () => setTimeout(() => end("stuck"), opts.stuckMs);
  let quiet = waitForStuck();
  /** The run is over: nothing ends it any more. */
  const done = () => {
    clearTimeout(limit);
    clearTimeout(quiet);
  };
  return {
    signal: stop.signal,
    reason: () => reason,
    end,
    active: () => {
      if (stop.signal.aborted) return;
      clearTimeout(quiet);
      quiet = waitForStuck();
    },
    done,
  };
}

/** What a run that was ended early adds to its result, for the scheduler and pd's output. */
export const endedAs = (reason: EndReason | null) =>
  reason === null
    ? {}
    : {
        timeout: { timedOut: true },
        stopped: { stopped: true },
        stuck: { stuck: true },
        browser_closed: { browserClosed: true },
      }[reason];

type Spawned = ReturnType<typeof Bun.spawn<"ignore", "pipe", "pipe">>;

/**
 * Follows a process until it ends, however that goes: once `signal` fires
 * it's asked to stop, and killed if it doesn't. Output still held open by
 * something it started isn't waited for.
 */
export async function followProcess(
  proc: Spawned,
  signal: AbortSignal,
  on: { stdout: (text: string) => void; stderr: (text: string) => void },
  graceMs = STOP_GRACE_MS,
): Promise<number> {
  let kill: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    proc.kill();
    kill = setTimeout(() => proc.kill("SIGKILL"), graceMs);
  };
  if (signal.aborted) stop();
  else signal.addEventListener("abort", stop, { once: true });
  const read = async (from: ReadableStream<Uint8Array>, to: (text: string) => void) => {
    const text = new TextDecoder();
    for await (const chunk of from) to(text.decode(chunk, { stream: true }));
    to(text.decode());
  };
  const reading = Promise.all([read(proc.stdout, on.stdout), read(proc.stderr, on.stderr)]);
  try {
    const code = await proc.exited;
    let drained: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      reading,
      new Promise((resolve) => {
        drained = setTimeout(resolve, DRAIN_MS);
      }),
    ]).finally(() => clearTimeout(drained));
    return code;
  } finally {
    signal.removeEventListener("abort", stop);
    clearTimeout(kill);
  }
}
