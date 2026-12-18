import { closeHostBrowser, hostAddress, hostDevtools } from "@broker-break/browser";
import {
  type Context,
  dropHostBrowser,
  helperStatus,
  hostBrowserOn,
  type RunLog,
  requestHostBrowser,
} from "@broker-break/core";

/**
 * Chrome on the person's computer for one run, when "Use Chrome on my
 * computer" is on: the helper there opens it with its own profile, the run
 * drives it over DevTools, and closes it at the end. When that can't happen
 * (no helper, a busy one, Chrome not answering), the run says why in its
 * log and uses the browser in the container, as before.
 */
export interface HostBrowser {
  /** Chrome's DevTools address, for the browser's MCP server. */
  endpoint: string;
  close(): Promise<void>;
}

/** Chrome usually answers in seconds; the helper asks for work every 5. */
const WAIT_MS = 60_000;

export interface HostBrowserDeps {
  address?: () => Promise<string>;
  devtools?: (address: string, port: number) => Promise<string | null>;
  /** Asks Chrome to quit over its DevTools address. */
  quit?: (endpoint: string) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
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
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  const fallBack = (why: string) => {
    opts.log?.note("Used the browser in Broker Break instead of Chrome on your computer", why);
    return null;
  };
  const port = deps.port ?? randomPort();
  // A little longer than the run may take, so a Chrome the run couldn't close still closes.
  let job: ReturnType<typeof requestHostBrowser>;
  try {
    job = requestHostBrowser(ctx, { port, minutes: opts.minutes + 5 });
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
      opts.log?.note("Opened Chrome on your computer");
      const close = async () => {
        await (deps.quit ?? closeHostBrowser)(endpoint);
        // Chrome quitting ends the helper's job. If it hasn't, the helper closes it on its next report.
        for (let i = 0; i < 10 && helperStatus(ctx).job?.id === id && helperStatus(ctx).job?.state === "running"; i++) {
          await sleep(1_000);
        }
        dropHostBrowser(ctx, id, "The run ended, so Chrome was closed.");
      };
      return { endpoint, close };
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
