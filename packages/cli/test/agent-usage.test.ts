import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addPerson,
  initialize,
  listRuns,
  openContext,
  recentActivity,
  runSteps,
  tokenReport,
} from "@broker-break/core";
import { runAgent } from "../src/agent";

const root = mkdtempSync(join(tmpdir(), "pd-usage-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("Claude Code runs: tokens and cost recorded, a stopped run keeps what it streamed, a crash isn't shown", async () => {
  const paths = {
    dataDir: join(root, "data"),
    keyFile: join(root, "secrets", "vault.key"),
    unlockedKeyFile: join(root, "run", "vault.key"),
  };
  await initialize(paths, { actor: "test" });
  const ctx = await openContext(paths, "scheduler");
  addPerson(ctx, {
    displayName: "Jane",
    jurisdiction: "AZ",
    consent: true,
    identifiers: [
      { kind: "name", value: "Jane Doe" },
      { kind: "city", value: "Tempe, AZ" },
    ],
  });
  process.env.CLAUDE_CODE_OAUTH_TOKEN = "sk-ant-oat01-test";

  // Stand-ins for claude that answer like --output-format stream-json.
  const fake = (name: string, body: string) => {
    const path = join(root, name);
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
    return path;
  };
  const line = (o: unknown) => `echo '${JSON.stringify(o)}'`;
  const done = fake(
    "claude",
    [
      'case "$*" in *stream-json*) ;; *) exit 9 ;; esac',
      line({ type: "assistant", message: { id: "m1", usage: { input_tokens: 5, output_tokens: 1 } } }),
      line({
        type: "result",
        result: "Did 0 jobs.",
        num_turns: 3,
        total_cost_usd: 0.42,
        is_error: false,
        usage: { input_tokens: 10, cache_creation_input_tokens: 200, cache_read_input_tokens: 700, output_tokens: 90 },
      }),
    ].join("\n"),
  );
  const r = (await runAgent(ctx, { maxJobs: 1, prepared: true, claude: done })) as { ran: boolean; summary: unknown };
  expect(r.ran).toBe(true);
  expect(r.summary).toMatchObject({ result: "Did 0 jobs.", costUsd: 0.42 });

  // Stopped at the time limit: no result line, but the messages so far count, and the log shows it.
  const slow = fake(
    "slow",
    `${line({ type: "assistant", message: { id: "m1", usage: { input_tokens: 400, output_tokens: 20 } } })}\nexec sleep 30`,
  );
  const t = (await runAgent(ctx, { maxJobs: 1, prepared: true, claude: slow, timeoutMinutes: 0.01 })) as {
    timedOut?: boolean;
  };
  expect(t.timedOut).toBe(true);

  // A claude that fails before doing anything stays on the Runs page with what it said, but isn't counted.
  await runAgent(ctx, { maxJobs: 1, prepared: true, claude: fake("broken", "echo oops >&2\nexit 2") });
  const [broken] = listRuns(ctx);
  expect(broken!.status).toBe("failed");
  expect(runSteps(ctx, broken!.id, { reveal: true }).steps.at(-1)).toMatchObject({
    summary: "Ended with an error",
    body: "oops\n",
  });

  const runs = recentActivity(ctx, { limit: 20 }).filter((e) => e.action === "agent.run");
  expect(runs.map((e) => e.details)).toEqual([
    { provider: "claude", jobs: 0, tokens: null, outcome: "error" },
    { provider: "claude", jobs: 0, tokens: 420, outcome: "timeout" },
    { provider: "claude", jobs: 0, tokens: 1000, outcome: "ok" },
  ]);
  const { totals } = tokenReport(ctx, "day");
  expect(totals).toMatchObject({ input: 1310, cached: 700, output: 110, runs: 2, unreported: 0, costUsd: 0.42 });
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
});
