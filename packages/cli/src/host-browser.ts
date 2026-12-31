import {
  closeHostBrowser,
  type Gate,
  HOST_GATE_PORT,
  hostAddress,
  hostDevtools,
  startGate,
  usesGate,
} from "@broker-break/browser";
import {
  type Context,
  dropHostBrowser,
  HOST_BROWSER_LEASE_MINUTES,
  HOST_BROWSER_SPARE_MINUTES,
  helperStatus,
  hostBrowserOn,
  keepHostBrowser,
  MINUTE_MS,
  type RunLog,
  requestHostBrowser,
} from "@broker-break/core";

/**
 * Chrome on the person's computer for one run, when "Use Chrome on my
 * computer" is on: the helper there opens it with its own profile, the run
 * drives it over DevTools, and closes it at the end. Chrome's only way out is
 * the gate in here, which keeps it off the home network (home-network.ts).
 * When that can't happen (no helper, a busy one, Chrome not answering or not
 * going through the gate), the run says why in its log and uses the browser
 * in the container, as before.
 */
export interface HostBrowser {
  /** Chrome's DevTools address, for the browser's MCP server. */
  endpoint: string;
  /** Where the gate notes the addresses it didn't open: the run's output folder. */
  noteIn(outputDir: string): void;
  /** Calls back once if Chrome closes before the run closes it: the person did, or the computer slept. */
  onGone(gone: () => void): void;
  close(): Promise<void>;
}

/** Chrome usually answers in seconds; the helper asks for work every 5. */
const WAIT_MS = 60_000;

/** How often the run says it still wants Chrome open: a few times before that runs out. */
const KEEP_MS = (HOST_BROWSER_LEASE_MINUTES * MINUTE_MS) / 8;

const FELL_BACK = "Used the browser in Broker Break instead of Chrome on your computer";

export interface HostBrowserDeps {
  address?: () => Promise<string>;
  devtools?: (address: string, port: number) => Promise<string | null>;
  /** Asks Chrome to quit over its DevTools address. */
  quit?: (endpoint: string) => Promise<void>;
  gate?: () => Promise<Gate>;
  /** Whether Chrome goes through the gate. */
  gated?: (endpoint: string, gate: Gate) => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  keepMs?: number;
  port?: number;
}

/** A port for Chrome's DevTools on the computer, away from the usual ones. */
const randomPort = () => 20_000 + Math.floor(Math.random() * 10_000);

export async function openHostBrowser(
  ctx: Context,
  opts: { minutes: number; log?: Pick<RunLog, "note"> },
  deps: HostBrowserDeps = {},
): Promise<HostBrowser | null> {
  if (!hostBrowserOn(ctx)) return null;
  let gate: Gate;
  try {
    // Before Chrome opens, so it never has a moment without it.
    gate = await (deps.gate ?? (() => startGate({ port: HOST_GATE_PORT })))();
  } catch (e) {
    opts.log?.note(FELL_BACK, `Broker Break couldn't guard Chrome's way out (${(e as Error).message}).`);
    return null;
  }
  const host = await openBehind(ctx, gate, opts, deps).catch(async (e) => {
    await gate.close();
    throw e;
  });
  if (!host) await gate.close();
  return host;
}

async function openBehind(
  ctx: Context,
  gate: Gate,
  opts: { minutes: number; log?: Pick<RunLog, "note"> },
  deps: HostBrowserDeps,
): Promise<HostBrowser | null> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  const fallBack = (why: string) => {
    opts.log?.note(FELL_BACK, why);
    return null;
  };
  const port = deps.port ?? randomPort();
  let job: ReturnType<typeof requestHostBrowser>;
  try {
    job = requestHostBrowser(ctx, { port, minutes: opts.minutes + HOST_BROWSER_SPARE_MINUTES });
  } catch (e) {
    return fallBack((e as Error).message);
  }
  if (typeof job === "string") return fallBack(job);
  const id = job.id;

  let address: string;
  try {
    address = await (deps.address ?? hostAddress)();
  } catch {
    dropHostBrowser(ctx, id, "Broker Break couldn't find this computer from inside Docker.");
    return fallBack("Broker Break couldn't find your computer from inside Docker (host.docker.internal).");
  }
  const ask = deps.devtools ?? hostDevtools;
  const until = now() + WAIT_MS;
  while (now() < until) {
    const state = helperStatus(ctx).job;
    if (state?.id !== id || state.state === "failed" || state.state === "done") {
      const said = state?.id === id ? state.log.trim().split("\n").slice(-3).join("\n") : "";
      return fallBack(said || "The helper stopped before Chrome opened.");
    }
    const endpoint = await ask(address, port);
    if (endpoint) {
      if (!(await (deps.gated ?? usesGate)(endpoint, gate))) {
        await (deps.quit ?? closeHostBrowser)(endpoint);
        dropHostBrowser(ctx, id, "Chrome didn't go through Broker Break, so it was closed.");
        return fallBack(
          "Chrome opened, but not in a way that keeps it off your home network, so it was closed again. Updating Broker Break usually fixes this.",
        );
      }
      opts.log?.note("Opened Chrome on your computer");
      let gone = () => {};
      const keep = setInterval(() => {
        if (keepHostBrowser(ctx, id)) return;
        clearInterval(keep);
        gone();
      }, deps.keepMs ?? KEEP_MS);
      const onGone = (callback: () => void) => {
        gone = callback;
      };
      const close = async () => {
        clearInterval(keep);
        await (deps.quit ?? closeHostBrowser)(endpoint);
        // Chrome quitting ends the helper's job. If it hasn't, the helper closes it on its next report.
        for (let i = 0; i < 10 && helperStatus(ctx).job?.id === id && helperStatus(ctx).job?.state === "running"; i++) {
          await sleep(1_000);
        }
        dropHostBrowser(ctx, id, "The run ended, so Chrome was closed.");
        await gate.close();
      };
      return { endpoint, noteIn: gate.noteIn, onGone, close };
    }
    await sleep(1_000);
  }
  const taken = helperStatus(ctx).job?.state === "running";
  dropHostBrowser(ctx, id, "The run stopped waiting for Chrome.");
  return fallBack(
    taken
      ? "Chrome on your computer didn't answer. Docker Desktop may not let the container reach it."
      : "The helper on your computer didn't pick this up in time.",
  );
}
