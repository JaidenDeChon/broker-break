import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Paths } from "../src/config";
import type { Context } from "../src/context";
import { webJob } from "../src/db/schema";
import { newId } from "../src/ids";
import { setSetting } from "../src/settings";
import { DROP_SETTING, RESULTS_ABOUT_YOU_SETTING } from "../src/web-jobs";

export function tempPaths(): Paths & { cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "pd-test-"));
  return {
    dataDir: join(root, "data"),
    keyFile: join(root, "secrets", "vault.key"),
    unlockedKeyFile: join(root, "run", "vault.key"),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

/**
 * For tests about something else: marks a person's one-time setup steps as made
 * and their web search and the broker watch as done far in the future, so
 * neither adds tasks or due jobs.
 */
export function quietMonitoring(ctx: Context, personId: string) {
  for (const s of [RESULTS_ABOUT_YOU_SETTING, DROP_SETTING]) setSetting(ctx.db, s, "test", personId);
  const far = "2100-01-01T00:00:00.000Z";
  for (const [kind, p] of [
    ["discover", personId],
    ["watch", null],
  ] as const) {
    ctx.db
      .insert(webJob)
      .values({
        id: newId(kind === "discover" ? "dsc" : "wch"),
        kind,
        personId: p,
        startedAt: far,
        finishedAt: far,
        agent: "test",
        result: "not_found",
      })
      .run();
  }
}
