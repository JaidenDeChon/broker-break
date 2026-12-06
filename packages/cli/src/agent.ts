import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { playwrightMcpServer } from "@broker-break/browser";
import { type Context, countDue, PdError, syncCatalogIfChanged } from "@broker-break/core";

/**
 * Runs Claude Code inside the container to work through due jobs. The agent
 * gets two MCP servers and nothing else: broker-break (the pd job loop) and
 * Playwright (a headless, in-memory browser). No shell, no file access.
 */

const REPO = join(import.meta.dir, "..", "..", "..");
const PD_TOOLS = ["next_job", "report_job", "status", "list_tasks"].map((t) => `mcp__broker-break__${t}`);

export interface AgentRunOptions {
  maxJobs: number;
  dryRun?: boolean;
  /** Path to the claude binary. */
  claude?: string;
}

function readCredential(): Record<string, string> {
  const file = process.env.PD_CLAUDE_TOKEN_FILE ?? "/run/secrets/claude_token";
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) return { CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN };
  if (process.env.ANTHROPIC_API_KEY) return { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY };
  if (!existsSync(file)) {
    // Missing entirely: same advice as empty.
    throw new PdError(
      "agent_not_configured",
      `No Claude credential. Run "claude setup-token" on your computer and save the token to secrets/claude_token.`,
      { file },
    );
  }
  const token = readFileSync(file, "utf8").trim();
  if (!token) {
    throw new PdError(
      "agent_not_configured",
      'secrets/claude_token is empty. Run "claude setup-token" and save the token there.',
    );
  }
  return token.startsWith("sk-ant-api") ? { ANTHROPIC_API_KEY: token } : { CLAUDE_CODE_OAUTH_TOKEN: token };
}

function agentInstructions(): string {
  const read = (p: string) => readFileSync(join(REPO, p), "utf8");
  const contract = read("AGENTS.md").split("## Part 2")[0];
  return [
    "You are the Broker Break agent. You find a household's listings on data broker sites so they can be removed.",
    "Use only the broker-break tools for jobs and the playwright tools for browsing. Where the playbook shows a pd command, call the matching tool instead: `pd next` is next_job and `pd report` is report_job.",
    "Save screenshots with browser_take_screenshot using a filename inside the output folder, and pass that path as the listing's evidence.",
    "",
    contract,
    "",
    read("agents/skills/scan.md"),
  ].join("\n");
}

export async function runAgent(ctx: Context, opts: AgentRunOptions) {
  syncCatalogIfChanged(ctx);
  const due = countDue(ctx);
  if (due === 0) return { ran: false, reason: "Nothing is due.", due };

  const credential = opts.dryRun ? {} : readCredential();
  const work = mkdtempSync(join(tmpdir(), "pd-agent-"));
  const outputDir = join(work, "evidence");
  mkdirSync(outputDir, { mode: 0o700 });
  const mcpConfig = join(work, "mcp.json");
  writeFileSync(
    mcpConfig,
    JSON.stringify({
      mcpServers: {
        "broker-break": { command: "pd", args: ["--actor", "claude-code", "mcp"] },
        playwright: playwrightMcpServer({ outputDir }),
      },
    }),
  );
  const prompt = `Work through due jobs: call next_job, do the job, call report_job, and repeat. Stop after ${opts.maxJobs} jobs or when next_job returns no job. Save screenshots under ${outputDir}. End with a one-line summary of how many jobs you did and their results, without any personal details.`;
  const args = [
    opts.claude ?? "claude",
    "-p",
    prompt,
    "--append-system-prompt",
    agentInstructions(),
    "--mcp-config",
    mcpConfig,
    "--strict-mcp-config",
    "--allowedTools",
    [...PD_TOOLS, "mcp__playwright"].join(","),
    "--disallowedTools",
    "Bash,Edit,Write,Read,Glob,Grep,WebFetch,WebSearch,NotebookEdit,Task",
    "--output-format",
    "json",
  ];
  if (opts.dryRun) {
    rmSync(work, { recursive: true, force: true });
    return { ran: false, dryRun: true, due, command: args.map((a) => (a.length > 120 ? `${a.slice(0, 117)}...` : a)) };
  }

  try {
    const proc = Bun.spawn(args, {
      cwd: work,
      env: { ...process.env, ...credential, PD_ACTOR: "claude-code", DISABLE_AUTOUPDATER: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    let summary: unknown = out.trim();
    try {
      const parsed = JSON.parse(out);
      summary = {
        result: parsed.result,
        turns: parsed.num_turns,
        costUsd: parsed.total_cost_usd,
        isError: parsed.is_error,
      };
    } catch {
      /* keep raw text */
    }
    return {
      ran: true,
      exitCode,
      dueBefore: due,
      dueAfter: countDue(ctx),
      summary,
      ...(exitCode !== 0 ? { stderr: err.slice(-2000) } : {}),
    };
  } finally {
    // Screenshots were copied into the vault, encrypted, by report_job.
    rmSync(work, { recursive: true, force: true });
  }
}
