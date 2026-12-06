import { join } from "node:path";
import type { Context } from "@broker-break/core";
import { type AppOptions, createApp } from "./app";
import { type AgentRunner, startScheduler } from "./scheduler";

export * from "./app";
export * from "./auth";
export * from "./scheduler";

export const DEFAULT_WEB_DIR = join(import.meta.dir, "..", "..", "web", "dist");

export interface ServeOptions extends AppOptions {
  port?: number;
  /** 127.0.0.1 by default. The container listens on 0.0.0.0 and Compose publishes it on localhost only. */
  hostname?: string;
  scheduler?: false | { everyMinutes?: number; maxJobsPerRun?: number; runAgent?: AgentRunner };
}

/** Starts the dashboard and, unless turned off, the scheduler. */
export function serve(ctx: Context, opts: ServeOptions = {}) {
  // The scheduler isn't a person: it can't finish tasks or change opt-out settings.
  const scheduler =
    opts.scheduler === false ? null : startScheduler({ ...ctx, actor: "scheduler" }, opts.scheduler ?? {});
  const app = createApp(ctx, { webDir: DEFAULT_WEB_DIR, ...opts, runNow: scheduler?.runNow });
  const server = Bun.serve({ port: opts.port ?? 4321, hostname: opts.hostname ?? "127.0.0.1", fetch: app.fetch });
  return {
    url: `http://localhost:${server.port}`,
    stop: () => {
      scheduler?.stop();
      server.stop();
    },
  };
}
