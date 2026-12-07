import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addPerson, initialize, openContext, recentActivity, tokenReport } from "@broker-break/core";
import { runAgent } from "../src/agent";

const root = mkdtempSync(join(tmpdir(), "pd-usage-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("a Claude Code run's tokens and cost are recorded, and a crash is kept as unreported", async () => {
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

  // A stand-in for claude that answers like --output-format json.
  const fake = join(root, "claude");
  const out = {
    result: "Did 0 jobs.",
    num_turns: 3,
    total_cost_usd: 0.42,
    is_error: false,
    usage: { input_tokens: 10, cache_creation_input_tokens: 200, cache_read_input_tokens: 700, output_tokens: 90 },
  };
  writeFileSync(fake, `#!/bin/sh\necho '${JSON.stringify(out)}'\n`);
  chmodSync(fake, 0o755);
  const r = (await runAgent(ctx, { maxJobs: 1, prepared: true, claude: fake })) as { ran: boolean };
  expect(r.ran).toBe(true);

  const broken = join(root, "broken");
  writeFileSync(broken, "#!/bin/sh\necho oops >&2\nexit 2\n");
  chmodSync(broken, 0o755);
  await runAgent(ctx, { maxJobs: 1, prepared: true, claude: broken });

  const runs = recentActivity(ctx, { limit: 10 }).filter((e) => e.action === "agent.run");
  expect(runs.map((e) => e.details)).toEqual([
    { provider: "claude", jobs: 0, tokens: null, outcome: "error" },
    { provider: "claude", jobs: 0, tokens: 1000, outcome: "ok" },
  ]);
  const { totals } = tokenReport(ctx, "day");
  expect(totals).toMatchObject({ input: 910, cached: 700, output: 90, runs: 2, unreported: 1, costUsd: 0.42 });
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
});
