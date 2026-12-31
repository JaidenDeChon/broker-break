import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PRIVACY_SIGNAL_FILE } from "@broker-break/browser";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { runLoop } from "../src/agent-loop";

const root = mkdtempSync(join(tmpdir(), "pd-mcp-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

// Tests here start `pd` in fresh Bun processes; on a busy machine that outruns bun's 5 s default.
setDefaultTimeout(30_000);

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
        [
          "ask_captcha_model",
          "clear_overlays",
          "list_listings",
          "list_people",
          "list_requests",
          "list_tasks",
          "next_job",
          "report_job",
          "request_history",
          "status",
          "wait_for_person",
          "watch_ad",
        ].sort(),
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
      // Outside a run pd started, nobody can see the browser: the agent reports blocked instead.
      const handoff = await client.callTool({ name: "wait_for_person", arguments: { job: next.job.id } });
      expect(handoff.isError).toBe(true);
      expect(text(handoff).error.code).toBe("no_live_browser");
      const cleared = await client.callTool({ name: "clear_overlays", arguments: {} });
      expect(text(cleared).error.code).toBe("no_live_browser");
      expect(text(bad).error.code).toBe("already_reported");
      // Letters to companies: none yet, and a made-up one gives a plain error.
      expect(text(await client.callTool({ name: "list_requests", arguments: {} }))).toEqual([]);
      const none = await client.callTool({ name: "request_history", arguments: { request: "cas_none" } });
      expect(text(none).error.code).toBe("case_not_found");
      expect(pd("requests")).toEqual([]);
      expect(text(await client.callTool({ name: "status", arguments: {} })).autopilot).toBe("unset");
    } finally {
      await client.close();
    }
  });

  test("a search takes away the privacy signal an opt-out left on", async () => {
    const files = mkdtempSync(join(tmpdir(), "pd-mcp-files-"));
    writeFileSync(join(files, PRIVACY_SIGNAL_FILE), "");
    const client = new Client({ name: "test", version: "0" });
    await client.connect(new StdioClientTransport({ command: "bun", args: [CLI, "mcp", "--files-dir", files], env }));
    try {
      await client.callTool({ name: "next_job", arguments: { kind: "scan" } });
      expect(existsSync(join(files, PRIVACY_SIGNAL_FILE))).toBe(false);
    } finally {
      await client.close();
      rmSync(files, { recursive: true, force: true });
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

  test("pd's own loop offers only the allowed tools and refuses the rest", async () => {
    const seen: string[][] = [];
    const results: { id: string; output: string }[][] = [];
    let turn = 0;
    const logged: string[] = [];
    const out = await runLoop({
      log: {
        message: (t) => logged.push(`said ${t}`),
        call: (id, name) => logged.push(`call ${id} ${name}`),
        result: (id, _out, isError) => logged.push(`result ${id}${isError ? " failed" : ""}`),
        tokens: () => {},
      },
      servers: { "broker-break": { command: "bun", args: [CLI, "--actor", "loop-test", "mcp"], timeout: 30_000 } },
      allowed: { "broker-break": ["status", "next_job"] },
      system: "sys",
      prompt: "go",
      model: { engine: "chat", baseUrl: "https://unused.example", apiKey: "", model: "m" },
      maxTurns: 5,
      env,
      session: (tools) => {
        seen.push(tools.map((t) => t.name).sort());
        return {
          async send() {
            turn++;
            const calls =
              turn === 1
                ? [
                    { id: "1", name: "status", arguments: "{}" },
                    { id: "2", name: "list_people", arguments: "{}" },
                    { id: "3", name: "status", arguments: "[1]" },
                  ]
                : [];
            return { text: turn === 1 ? "" : "Did 0 jobs.", calls, usage: { input: 1, output: 1, cached: 0 } };
          },
          addResults: (r) => results.push(r),
        };
      },
    });
    expect(seen).toEqual([["next_job", "status"]]);
    expect(JSON.parse(results[0]![0]!.output)).toHaveProperty("people");
    expect(results[0]![1]!.output).toContain("no tool called list_people");
    expect(results[0]![2]!.output).toContain("JSON object");
    expect(logged).toEqual([
      "call 1 status",
      "result 1",
      "call 2 list_people",
      "result 2 failed",
      "call 3 status",
      "result 3 failed",
      "said Did 0 jobs.",
    ]);
    expect(out).toEqual({
      result: "Did 0 jobs.",
      turns: 2,
      toolCalls: 3,
      usage: { input: 2, output: 2, cached: 0, reported: true },
    });
  });

  test("pd agent use, show and a dry run with an API-key provider", () => {
    const set = Bun.spawnSync(["bun", CLI, "agent", "use", "openrouter", "--model", "x/y", "--key-stdin"], {
      env,
      stdin: new TextEncoder().encode("sk-or-test\n"),
    });
    expect(JSON.parse(set.stdout.toString())).toMatchObject({ provider: "openrouter", hasKey: true, problem: null });
    expect(set.stdout.toString()).not.toContain("sk-or-test");
    const dry = pd("agent", "run", "--dry-run");
    expect(dry).toMatchObject({ dryRun: true, provider: "openrouter", model: "x/y" });
    expect(dry.tools).toContain("browser_navigate");
    expect(dry.tools).not.toContain("browser_evaluate");
    const agent = Bun.spawnSync(["bun", CLI, "--actor", "claude-code", "agent", "use", "claude"], { env });
    expect(JSON.parse(agent.stdout.toString()).error.code).toBe("person_only");
    const ext = pd("agent", "mcp-config", "--compose-file", "/home/me/broker-break/compose.yaml");
    expect(ext.mcpServers["broker-break"].args.slice(0, 7)).toEqual([
      "compose",
      "-f",
      "/home/me/broker-break/compose.yaml",
      "exec",
      "-T",
      "app",
      "pd",
    ]);
    expect(ext.allowTools.playwright).toContain("browser_snapshot");
  });
});
