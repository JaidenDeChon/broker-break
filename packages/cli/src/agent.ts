import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { playwrightMcpServer, SAFE_BROWSER_TOOLS } from "@broker-break/browser";
import { type Context, checkMail, countDue, PdError, queueHumanSteps, syncCatalogIfChanged } from "@broker-break/core";

/**
 * Runs Claude Code inside the container to work through due jobs. The agent
 * gets two MCP servers and nothing else: broker-break (the pd job loop) and
 * Playwright (a headless, in-memory browser), each limited to named tools.
 * Claude's own shell, file and web tools are disallowed.
 */

const REPO = join(import.meta.dir, "..", "..", "..");
const ALLOWED_TOOLS = [
  ...["next_job", "report_job", "status", "list_tasks"].map((t) => `mcp__broker-break__${t}`),
  ...SAFE_BROWSER_TOOLS.map((t) => `mcp__playwright__${t}`),
  // Playwright only uploads files from its output folder, where the only
  // things are this run's screenshots and a redacted ID while a job that may send it is open.
  "mcp__playwright__browser_file_upload",
];
const MISSING_TOKEN = 'Run "claude setup-token" on your computer and save the token to secrets/claude_token.';

export interface AgentRunOptions {
  maxJobs: number;
  dryRun?: boolean;
  /** Path to the claude binary. */
  claude?: string;
  /** The caller already synced the catalog, checked mail and queued human steps (the scheduler does). */
  prepared?: boolean;
  /** Stop the agent after this long. */
  timeoutMinutes?: number;
}

export const AGENT_TIMEOUT_MINUTES = 60;

function readCredential(): Record<string, string> {
  const file = process.env.PD_CLAUDE_TOKEN_FILE ?? "/run/secrets/claude_token";
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) return { CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN };
  if (process.env.ANTHROPIC_API_KEY) return { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY };
  const token = existsSync(file) ? readFileSync(file, "utf8").trim() : "";
  if (!token) throw new PdError("agent_not_configured", `No Claude credential. ${MISSING_TOKEN}`, { file });
  return token.startsWith("sk-ant-api") ? { ANTHROPIC_API_KEY: token } : { CLAUDE_CODE_OAUTH_TOKEN: token };
}

function agentInstructions(): string {
  const read = (p: string) => readFileSync(join(REPO, p), "utf8");
  const contract = read("AGENTS.md").split("## Part 2")[0];
  return [
    "You are the Broker Break agent. You find a household's listings on data broker sites and file opt-outs to remove them.",
    "Use only the broker-break tools for jobs and the playwright tools for browsing. Where a playbook shows a pd command, call the matching tool instead: `pd next` is next_job and `pd report` is report_job.",
    "Use browser_file_upload only for a file a job lists under `files`, and only on that job's opt-out form.",
    "Save screenshots with browser_take_screenshot using a filename inside the output folder, and pass that path as the listing's evidence.",
    "",
    contract,
    "",
    read("agents/skills/scan.md"),
    "",
    read("agents/skills/recheck.md"),
    "",
    read("agents/skills/opt-out.md"),
    "",
    read("agents/skills/confirm-email.md"),
    "",
    read("agents/skills/discover.md"),
    "",
    read("agents/skills/watch.md"),
  ].join("\n");
}

export async function runAgent(ctx: Context, opts: AgentRunOptions) {
  // Confirmation links become jobs; steps only a person can do are queued even when no agent job is due.
  // A dry run only reads.
  let mail = null;
  if (!opts.prepared) {
    syncCatalogIfChanged(ctx);
    mail = opts.dryRun ? null : await checkMail(ctx).catch(() => null);
    if (!opts.dryRun) queueHumanSteps(ctx);
  }
  const due = countDue(ctx);
  if (due === 0) return { ran: false, reason: "Nothing is due.", due, ...(mail ? { mail } : {}) };

  const credential = opts.dryRun ? {} : readCredential();
  const work = mkdtempSync(join(tmpdir(), "pd-agent-"));
  const outputDir = join(work, "evidence");
  mkdirSync(outputDir, { mode: 0o700 });
  const mcpConfig = join(work, "mcp.json");
  writeFileSync(
    mcpConfig,
    JSON.stringify({
      mcpServers: {
        "broker-break": {
          command: "pd",
          args: ["--actor", "claude-code", "mcp", "--max-jobs", String(opts.maxJobs), "--files-dir", outputDir],
        },
        playwright: playwrightMcpServer({ outputDir }),
      },
    }),
  );
  const prompt = `Work through due jobs: call next_job, do the job, call report_job, and repeat. Stop after ${opts.maxJobs} jobs or when next_job returns no job. Save screenshots under ${outputDir}; files a job hands out are there too. End with a one-line summary of how many jobs you did and their results, without any personal details.`;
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
    ALLOWED_TOOLS.join(","),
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
      env: { ...process.env, ...credential, DISABLE_AUTOUPDATER: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    let timedOut = false;
    const timer = setTimeout(
      () => {
        timedOut = true;
        proc.kill();
      },
      (opts.timeoutMinutes ?? AGENT_TIMEOUT_MINUTES) * 60_000,
    );
    const [out, err, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]).finally(() => clearTimeout(timer));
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
      ...(timedOut ? { timedOut: true } : {}),
      dueBefore: due,
      dueAfter: countDue(ctx),
      summary,
      ...(exitCode !== 0 ? { stderr: err.slice(-2000) } : {}),
    };
  } finally {
    // Screenshots were sealed into the vault by report_job; anything left here is removed.
    rmSync(work, { recursive: true, force: true });
  }
}
