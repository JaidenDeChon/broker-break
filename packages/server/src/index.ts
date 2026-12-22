import { join } from "node:path";
import type { Context } from "@broker-break/core";
import { type AppOptions, createApp } from "./app";
import { type BridgeOptions, startBridges } from "./bridges";
import { type PhoneUploadOptions, PhoneUploads } from "./phone";
import { type AgentRunner, startScheduler } from "./scheduler";

export * from "./app";
export * from "./auth";
export * from "./bridges";
export * from "./phone";
export * from "./scheduler";
export * from "./unlock";

export const DEFAULT_WEB_DIR = join(import.meta.dir, "..", "..", "web", "dist");

export interface ServeOptions extends AppOptions {
  port?: number;
  /** 127.0.0.1 by default. The container listens on 0.0.0.0 and Compose publishes it on localhost only. */
  hostname?: string;
  /** Adding a redacted ID from a phone over the local network. On unless false. */
  phoneUpload?: false | PhoneUploadOptions;
  scheduler?: false | { everyMinutes?: number; maxJobsPerRun?: number; runAgent?: AgentRunner };
  /** Discord and text messages set up in the dashboard. On with the scheduler, unless turned off. */
  bridges?: false | BridgeOptions;
}

/** Starts the dashboard and, unless turned off, the scheduler and the message bridges. */
export function serve(ctx: Context, opts: ServeOptions = {}) {
  // The scheduler isn't a person: it can't finish tasks or change opt-out settings.
  const scheduler =
    opts.scheduler === false ? null : startScheduler({ ...ctx, actor: "scheduler" }, opts.scheduler ?? {});
  // "Dashboard only" (no scheduler) starts no background work at all.
  const stopBridges = opts.bridges === false || opts.scheduler === false ? null : startBridges(ctx, opts.bridges ?? {});
  const webDir = opts.webDir ?? DEFAULT_WEB_DIR;
  const phone = opts.phoneUpload === false ? undefined : new PhoneUploads(ctx, { webDir, ...opts.phoneUpload });
  const app = createApp(ctx, {
    ...opts,
    webDir,
    runNow: scheduler?.runNow,
    checkState: scheduler?.check,
    phone,
    // Nothing more may touch the closed database: stop the background work at once, then the process.
    restartAfterRestore:
      opts.restartAfterRestore &&
      (() => {
        scheduler?.stop();
        stopBridges?.();
        phone?.close();
        setTimeout(() => opts.restartAfterRestore?.(), 500);
      }),
  });
  const server = Bun.serve({ port: opts.port ?? 4321, hostname: opts.hostname ?? "127.0.0.1", fetch: app.fetch });
  return {
    url: `http://localhost:${server.port}`,
    stop: () => {
      scheduler?.stop();
      stopBridges?.();
      phone?.close();
      server.stop();
    },
  };
}
