import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = mkdtempSync(join(tmpdir(), "pd-mcp-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const CLI = join(import.meta.dir, "..", "src", "index.ts");
const brokers = join(root, "brokers");
const env: Record<string, string> = {
  ...(process.env as Record<string, string>),
  PD_DATA_DIR: join(root, "data"),
  PD_VAULT_KEY_FILE: join(root, "secrets", "vault.key"),
  PD_BROKERS_DIR: brokers,
};

function pd(...args: string[]) {
  return JSON.parse(Bun.spawnSync(["bun", CLI, ...args], { env }).stdout.toString());
}

describe("pd mcp", () => {
  test("serves the job loop as tools", async () => {
    Bun.spawnSync(["mkdir", "-p", brokers]);
    writeFileSync(
      join(brokers, "testbroker.yaml"),
      `slug: testbroker
name: Test Broker
domain: testbroker.com
category: people_search
tier: 1
search: { url: "https://testbroker.com/s?n={full_name}", by: [name] }
opt_out: { method: form, url: "https://testbroker.com/optout" }
recheck_days: 30
sources: [{ title: test, url: "https://example.org" }]
`,
    );
    pd("init");
    pd("person", "add", "--name", "Jane", "--state", "AZ", "--consent", "--legal-name", "Jane Doe");

    const dry = pd("agent", "run", "--dry-run");
    expect(dry.dryRun).toBe(true);
    expect(dry.due).toBe(3); // the scan, a web search for Jane and the household's broker watch
    expect(dry.command).toContain("--strict-mcp-config");
    expect(dry.command[dry.command.indexOf("--disallowedTools") + 1]).toContain("Bash");

    const client = new Client({ name: "test", version: "0" });
    await client.connect(new StdioClientTransport({ command: "bun", args: [CLI, "--actor", "mcp-test", "mcp"], env }));
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual(
        ["list_listings", "list_people", "list_tasks", "next_job", "report_job", "status"].sort(),
      );
      const text = (r: unknown) => JSON.parse((r as { content: { text: string }[] }).content[0]!.text);
      const next = text(await client.callTool({ name: "next_job", arguments: {} }));
      expect(next.job.broker.slug).toBe("testbroker");
      expect(next.job.search.urls).toEqual(["https://testbroker.com/s?n=Jane%20Doe"]);
      const reported = text(
        await client.callTool({ name: "report_job", arguments: { job: next.job.id, result: "not_found" } }),
      );
      expect(reported.result).toBe("not_found");
      const bad = await client.callTool({ name: "report_job", arguments: { job: next.job.id, result: "not_found" } });
      expect(bad.isError).toBe(true);
      expect(text(bad).error.code).toBe("already_reported");
    } finally {
      await client.close();
    }
  });

  test("--max-jobs caps how many jobs one session hands out", async () => {
    writeFileSync(
      join(brokers, "second.yaml"),
      (await Bun.file(join(brokers, "testbroker.yaml")).text()).replaceAll("testbroker", "second"),
    );
    const client = new Client({ name: "test", version: "0" });
    await client.connect(new StdioClientTransport({ command: "bun", args: [CLI, "mcp", "--max-jobs", "1"], env }));
    try {
      const text = (r: unknown) => JSON.parse((r as { content: { text: string }[] }).content[0]!.text);
      expect(text(await client.callTool({ name: "next_job", arguments: {} })).job.broker.slug).toBe("second");
      const capped = text(await client.callTool({ name: "next_job", arguments: {} }));
      expect(capped.job).toBeNull();
      expect(capped.reason).toContain("limit");
    } finally {
      await client.close();
    }
  });
});
