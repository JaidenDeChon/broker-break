import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { playwrightMcpServer, SAFE_BROWSER_TOOLS } from "@broker-break/browser";
import {
  type Context,
  checkMail,
  countDue,
  PdError,
  queueHumanSteps,
  readSecret,
  resolveSetting,
  syncCatalogIfChanged,
} from "@broker-break/core";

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

/** Variables that pick Claude Code's endpoint, credential or models: only agentModel's reach the agent. */
const isModelVar = (k: string) =>
  k.startsWith("ANTHROPIC_") || k.startsWith("CLAUDE_CODE_USE_") || k === "CLAUDE_CODE_OAUTH_TOKEN";

/**
 * Where the agent's model runs. Ollama (PD_OLLAMA_URL and PD_AGENT_MODEL):
 * Claude Code talks to a local model through Ollama's Anthropic-compatible
 * API, so nothing goes to a cloud model and no token is needed. Otherwise
 * Claude, with the token from secrets/claude_token.
 */
export function agentModel(env: Record<string, string | undefined> = process.env): {
  env: Record<string, string>;
  args: string[];
} {
  const ollama = env.PD_OLLAMA_URL?.trim();
  const model = env.PD_AGENT_MODEL?.trim();
  if (ollama) {
    if (!URL.canParse(ollama) || !/^https?:$/.test(new URL(ollama).protocol)) {
      throw new PdError("agent_not_configured", "PD_OLLAMA_URL should look like http://host.docker.internal:11434.");
    }
    if (!model) {
      throw new PdError(
        "agent_not_configured",
        "With Ollama, set PD_AGENT_MODEL to a tool-capable model, like qwen3.5.",
      );
    }
    // The point of Ollama here is keeping personal details off other servers.
    if (/(^|[-:])cloud$/i.test(model) || /(^|\.)ollama\.com$/i.test(new URL(ollama).hostname)) {
      throw new PdError("agent_not_configured", "Use a model running on your own computer, not an Ollama cloud model.");
    }
    return {
      env: {
        ANTHROPIC_BASE_URL: ollama,
        ANTHROPIC_AUTH_TOKEN: "ollama",
        ANTHROPIC_API_KEY: "",
        // Claude Code's side calls use these names; Ollama only has the one model.
        ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
        ANTHROPIC_DEFAULT_SONNET_MODEL: model,
        ANTHROPIC_DEFAULT_OPUS_MODEL: model,
        CLAUDE_CODE_SUBAGENT_MODEL: model,
        // No telemetry or error reports to Anthropic either.
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      },
      args: ["--model", model],
    };
  }
  return { env: readCredential(env), args: model ? ["--model", model] : [] };
}

/**
 * For the host scripts: the model settings as lines, "env=KEY=VALUE" and
 * "arg=VALUE", so the checks and variables live here only. On the host,
 * Claude uses the person's own login, so only Ollama sets variables.
 */
export function hostModelLines(env: Record<string, string | undefined>): string {
  const m = env.PD_OLLAMA_URL?.trim()
    ? agentModel(env)
    : { env: {}, args: env.PD_AGENT_MODEL?.trim() ? ["--model", env.PD_AGENT_MODEL.trim()] : [] };
  return [...Object.entries(m.env).map(([k, v]) => `env=${k}=${v}`), ...m.args.map((a) => `arg=${a}`)].join("\n");
}

function readCredential(env: Record<string, string | undefined>): Record<string, string> {
  if (env.CLAUDE_CODE_OAUTH_TOKEN) return { CLAUDE_CODE_OAUTH_TOKEN: env.CLAUDE_CODE_OAUTH_TOKEN };
  if (env.ANTHROPIC_API_KEY) return { ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY };
  const token = readSecret("claude_token", { fileVar: "PD_CLAUDE_TOKEN_FILE" });
  if (!token) throw new PdError("agent_not_configured", `No Claude credential. ${MISSING_TOKEN}`);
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
    "",
    read("agents/skills/draft.md"),
  ].join("\n");
}

// Belt and braces: --restricted and dontAsk already refuse anything not allowed.
const DISALLOWED_TOOLS =
  "Bash,PowerShell,Edit,Write,Read,Glob,Grep,WebFetch,WebSearch,NotebookEdit,Task,Agent,Skill,LSP";
const WORK_PREFIX = "pd-agent-";
const HOST_PREFIX = "pd-host-";
/** Stand-ins in the host's argument list for files the host script writes. */
const SYSTEM_FILE = "{system_file}";
const MCP_FILE = "{mcp_file}";

/** Catalog sync, mail and person-only steps, before counting what's due. A dry run only reads. */
async function prepare(ctx: Context, dryRun = false) {
  syncCatalogIfChanged(ctx);
  const mail = dryRun ? null : await checkMail(ctx).catch(() => null);
  if (!dryRun) queueHumanSteps(ctx);
  return mail;
}

type McpServer = { command: string; args: string[] };

/**
 * Everything one agent run needs, for Claude Code started here or on the
 * person's computer: a private work folder (screenshots, files a job hands
 * out), the two MCP servers, the instructions, and one argument list. The
 * arguments allow only the two servers' named tools: --restricted drops
 * command-running tools and ignores the person's own settings, hooks and
 * plugins, dontAsk refuses anything not allowed instead of asking, and no
 * transcript is saved (on a host it would hold personal details in plain
 * text). `wrap` changes how each server starts (from the host, through
 * docker compose exec).
 */
function agentPlan(maxJobs: number, prefix: string, wrap: (s: McpServer) => McpServer = (s) => s) {
  const work = mkdtempSync(join(tmpdir(), prefix));
  const outputDir = join(work, "evidence");
  mkdirSync(outputDir, { mode: 0o700 });
  const mcp = {
    mcpServers: {
      "broker-break": wrap({
        command: "pd",
        args: ["--actor", "claude-code", "mcp", "--max-jobs", String(maxJobs), "--files-dir", outputDir],
      }),
      playwright: wrap(playwrightMcpServer({ outputDir })),
    },
  };
  const prompt = `Work through due jobs: call next_job, do the job, call report_job, and repeat. Stop after ${maxJobs} jobs or when next_job returns no job. Save screenshots under ${outputDir}; files a job hands out are there too. End with a one-line summary of how many jobs you did and their results, without any personal details.`;
  const args = [
    "-p",
    prompt,
    "--append-system-prompt-file",
    SYSTEM_FILE,
    "--mcp-config",
    MCP_FILE,
    "--strict-mcp-config",
    "--restricted",
    "--permission-mode",
    "dontAsk",
    "--permission-prompts",
    "none",
    "--no-session-persistence",
    "--allowedTools",
    ALLOWED_TOOLS.join(","),
    "--disallowedTools",
    DISALLOWED_TOOLS,
    "--output-format",
    "json",
  ];
  return { work, parts: { system: agentInstructions(), mcp: JSON.stringify(mcp), args: args.join("\n") } };
}

type HostPart = keyof ReturnType<typeof agentPlan>["parts"];
const HOST_PARTS: HostPart[] = ["system", "mcp", "args"];
const PLAN_FILE = "plan.json";

/** Host runs' work folders, oldest first. */
function hostWorks() {
  return readdirSync(tmpdir())
    .filter((f) => f.startsWith(HOST_PREFIX))
    .map((f) => join(tmpdir(), f))
    .map((dir) => ({ dir, age: Date.now() - statSync(dir).mtimeMs }));
}

/** A host run's work folder that host-plan made, or nothing: host commands take a path from outside. */
function ownWork(work: string): string {
  const dir = resolve(work);
  if (
    dirname(dir) !== resolve(tmpdir()) ||
    !basename(dir).startsWith(HOST_PREFIX) ||
    !existsSync(join(dir, PLAN_FILE))
  ) {
    throw new PdError("invalid_args", "That isn't a host agent work folder.");
  }
  return dir;
}

/**
 * For an agent on the person's computer (scripts/host-agent.sh): prepares a
 * run inside the container and keeps its parts in the work folder. Claude
 * Code on the host then starts both MCP servers in the container, so the key,
 * the data and the browser never leave it. One run at a time: a folder older
 * than a run may last was left by a run that didn't finish, and is removed.
 */
export async function planHostRun(ctx: Context, maxJobs: number) {
  if (!resolveSetting(ctx, "agent.on_host")) {
    throw new PdError("agent_in_container", 'The agent runs in the container. Turn on "agent.on_host" first.');
  }
  for (const w of hostWorks()) {
    if (w.age < AGENT_TIMEOUT_MINUTES * 60_000) {
      throw new PdError("agent_busy", "Another run from this computer is still going.");
    }
    rmSync(w.dir, { recursive: true, force: true });
  }
  await prepare(ctx);
  const due = countDue(ctx);
  if (due === 0) return { due };
  const plan = agentPlan(maxJobs, HOST_PREFIX, (s) => ({
    command: "docker",
    // The host script sets COMPOSE_FILE, since Claude Code runs in an empty folder.
    args: ["compose", "exec", "-T", "app", s.command, ...s.args],
  }));
  writeFileSync(join(plan.work, PLAN_FILE), JSON.stringify(plan.parts), { mode: 0o600 });
  return { due, work: plan.work, parts: HOST_PARTS };
}

/** One part of a host run's plan, as plain text for a file. */
export function hostPart(work: string, part: string): string {
  if (!(HOST_PARTS as string[]).includes(part)) throw new PdError("invalid_args", `Parts: ${HOST_PARTS.join(", ")}.`);
  return JSON.parse(readFileSync(join(ownWork(work), PLAN_FILE), "utf8"))[part];
}

/** Removes a host run's work folder; screenshots were sealed into the vault as they were reported. */
export function finishHostRun(work: string) {
  rmSync(ownWork(work), { recursive: true, force: true });
  return { removed: true };
}

export async function runAgent(ctx: Context, opts: AgentRunOptions) {
  // Confirmation links become jobs; steps only a person can do are queued even when no agent job is due.
  const mail = opts.prepared ? null : await prepare(ctx, opts.dryRun);
  const due = countDue(ctx);
  if (due === 0) return { ran: false, reason: "Nothing is due.", due, ...(mail ? { mail } : {}) };
  if (resolveSetting(ctx, "agent.on_host")) {
    return { ran: false, reason: "The agent runs on your computer (agent.on_host), not in the container.", due };
  }

  const model = opts.dryRun ? { env: {}, args: [] } : agentModel();
  const { work, parts } = agentPlan(opts.maxJobs, WORK_PREFIX);
  const files: Record<string, string> = { [SYSTEM_FILE]: join(work, "system.md"), [MCP_FILE]: join(work, "mcp.json") };
  writeFileSync(files[SYSTEM_FILE]!, parts.system);
  writeFileSync(files[MCP_FILE]!, parts.mcp);
  const args = [opts.claude ?? "claude", ...parts.args.split("\n").map((a) => files[a] ?? a), ...model.args];
  if (opts.dryRun) {
    rmSync(work, { recursive: true, force: true });
    return { ran: false, dryRun: true, due, command: args.map((a) => (a.length > 120 ? `${a.slice(0, 117)}...` : a)) };
  }

  try {
    const proc = Bun.spawn(args, {
      cwd: work,
      // Only the chosen model's credential: a Claude token in the environment must not reach Ollama, or the reverse.
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !isModelVar(k))),
        ...model.env,
        DISABLE_AUTOUPDATER: "1",
      },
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
