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
import {
  homeNetworkNote,
  permissionNote,
  playwrightMcpServer,
  privacySignalNote,
  SAFE_BROWSER_TOOLS,
  wallNotes,
} from "@broker-break/browser";
import {
  type AgentConfig,
  agentKey,
  agentProvider,
  type Context,
  checkAgentConfig,
  checkMail,
  claudeStreamTap,
  countDue,
  emptyUsage,
  finishAgentRun,
  getAgentConfig,
  liveBrowsersDir,
  loopSettings,
  MINUTE_MS,
  onRunStop,
  PdError,
  pruneRunLogs,
  queueHumanSteps,
  RUN_LIMIT_MINUTES,
  RUN_STUCK_MINUTES,
  RunLog,
  type RunOutcome,
  requestHostAgentRun,
  resolvePaths,
  resolveSetting,
  STEP_LIMIT_MINUTES,
  startAgentRun,
  syncCatalogIfChanged,
} from "@broker-break/core";
import { type McpServer, runLoop } from "./agent-loop";
import { type HostBrowser, openHostBrowser } from "./host-browser";
import { endedAs, followProcess, watchRun } from "./run-watch";

/**
 * Runs the agent inside the container to work through due jobs, with the AI
 * chosen under Settings > AI agent (or "pd agent use"). Whatever the AI, it
 * gets two MCP servers and nothing else: broker-break (the pd job loop) and
 * Playwright (a headless, in-memory browser), each limited to named tools.
 * Claude and Ollama run through Claude Code, with its own shell, file and web
 * tools disallowed; API-key providers run through pd's own loop
 * (agent-loop.ts), which has no other tools to give.
 */

const REPO = join(import.meta.dir, "..", "..", "..");
/** The tools each MCP server may offer the agent, whichever AI runs it. */
export const AGENT_TOOLS = {
  "broker-break": [
    "next_job",
    "report_job",
    "ask_captcha_model",
    "wait_for_person",
    "clear_overlays",
    "watch_ad",
    "status",
    "list_tasks",
  ],
  // Playwright only uploads files from its output folder, where the only
  // things are this run's screenshots and a redacted ID while a job that may send it is open.
  playwright: [...SAFE_BROWSER_TOOLS, "browser_file_upload"],
} as const;
const ALLOWED_TOOLS = Object.entries(AGENT_TOOLS).flatMap(([server, tools]) =>
  tools.map((t) => `mcp__${server}__${t}`),
);
const MISSING_TOKEN =
  'Run "claude setup-token" on your computer and paste the token under Settings > AI agent, or save it to secrets/claude_token.';

export interface AgentRunOptions {
  maxJobs: number;
  dryRun?: boolean;
  /** Path to the claude binary. */
  claude?: string;
  /** The caller already synced the catalog, checked mail and queued human steps (the scheduler does). */
  prepared?: boolean;
  /** Stop the agent after this long. */
  timeoutMinutes?: number;
  /** Stop it once nothing has happened for this long. */
  stuckMinutes?: number;
}

/** Model turns per job for pd's own loop; a job rarely needs half this many. */
const TURNS_PER_JOB = 60;

/** Variables that pick Claude Code's endpoint, credential or models: only claudeCodeModel's reach the agent. */
const isModelVar = (k: string) =>
  k.startsWith("ANTHROPIC_") || k.startsWith("CLAUDE_CODE_USE_") || k === "CLAUDE_CODE_OAUTH_TOKEN";

/**
 * Claude Code's settings for Claude or Ollama. Ollama: Claude Code talks to a
 * local model through Ollama's Anthropic-compatible API, so nothing goes to a
 * cloud model and no token is needed. Claude: the token or API key.
 */
export function claudeCodeModel(cfg: AgentConfig, credential: string): { env: Record<string, string>; args: string[] } {
  const c = checkAgentConfig(cfg);
  const args = c.model ? ["--model", c.model] : [];
  if (c.provider === "ollama") {
    const model = c.model!;
    return {
      env: {
        ANTHROPIC_BASE_URL: c.baseUrl!,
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
      args,
    };
  }
  if (c.provider !== "claude") throw new PdError("agent_not_configured", "Claude Code runs Claude or Ollama only.");
  if (!credential) throw new PdError("agent_not_configured", `No Claude credential. ${MISSING_TOKEN}`);
  return {
    env: credential.startsWith("sk-ant-api")
      ? { ANTHROPIC_API_KEY: credential }
      : { CLAUDE_CODE_OAUTH_TOKEN: credential },
    args,
  };
}

/**
 * For the host scripts: the model settings as lines, "env=KEY=VALUE" and
 * "arg=VALUE", so the checks and variables live here only. On the host,
 * Claude uses the person's own login, so only Ollama sets variables. The
 * host's own PD_OLLAMA_URL is used: the container's address for Ollama isn't
 * the host's. With Ollama chosen in the app, a run without that address
 * would quietly go to Claude instead, so it stops.
 */
export function hostModelLines(env: Record<string, string | undefined>, saved?: AgentConfig): string {
  const model = env.PD_AGENT_MODEL?.trim() || (saved?.provider === "ollama" ? saved.model : undefined);
  if (saved?.provider === "ollama" && !env.PD_OLLAMA_URL?.trim()) {
    throw new PdError(
      "agent_not_configured",
      "Ollama is chosen in the app. Run the script with PD_OLLAMA_URL set to Ollama's address on this computer, like http://localhost:11434.",
    );
  }
  const m = env.PD_OLLAMA_URL?.trim()
    ? claudeCodeModel({ provider: "ollama", baseUrl: env.PD_OLLAMA_URL, model }, "")
    : { env: {}, args: model ? ["--model", model] : [] };
  return [...Object.entries(m.env).map(([k, v]) => `env=${k}=${v}`), ...m.args.map((a) => `arg=${a}`)].join("\n");
}

/** The agent's instructions: the contract and every playbook. */
export function agentInstructions(): string {
  const read = (p: string) => readFileSync(join(REPO, p), "utf8");
  const contract = read("AGENTS.md").split("## Part 2")[0];
  return [
    "You are the Broker Break agent. You find a household's listings on data broker sites and file opt-outs to remove them.",
    "Use only the broker-break tools for jobs and the playwright tools for browsing. Where a playbook shows a pd command, call the matching tool instead: `pd next` is next_job, `pd report` is report_job and `pd captcha ask` is ask_captcha_model. wait_for_person hands a bot check to a person, clear_overlays hides pop-ups covering the page, and watch_ad brings back an ad wall whose ad you may watch, as AGENTS.md describes.",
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
const CLAUDE_CODE_ACTOR = "claude-code";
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

/**
 * The two MCP servers for one run, with handed-out files and screenshots in
 * `outputDir`. The browser keeps the household's saved profile (cookies from
 * bot checks passed before), from the data folder.
 */
function agentServers(opts: {
  actor: string;
  outputDir: string;
  maxJobs?: number;
  /** The agent run the jobs are counted to. */
  run?: string;
  /** Chrome on the person's computer, when the run drives that (see host-browser.ts). */
  cdpEndpoint?: string;
  /** Tell sites not to sell or share data (the "agent.privacy_signal" setting). */
  privacySignal?: boolean;
}): Record<string, McpServer> {
  return {
    "broker-break": {
      command: "pd",
      args: [
        "--actor",
        opts.actor,
        "mcp",
        ...(opts.maxJobs ? ["--max-jobs", String(opts.maxJobs)] : []),
        ...(opts.run ? ["--run", opts.run] : []),
        "--files-dir",
        opts.outputDir,
      ],
      timeout: STEP_LIMIT_MINUTES.other * MINUTE_MS,
    },
    // A page can stop answering, and the browser then waits on it for good.
    playwright: {
      ...playwrightMcpServer({
        outputDir: opts.outputDir,
        dataDir: resolvePaths().dataDir,
        liveDir: liveBrowsersDir(resolvePaths().dataDir),
        run: opts.run,
        cdpEndpoint: opts.cdpEndpoint,
        privacySignal: opts.privacySignal,
      }),
      timeout: STEP_LIMIT_MINUTES.browser * MINUTE_MS,
    },
  };
}

/** The instruction that starts a run. */
const runPrompt = (maxJobs: number, outputDir: string) =>
  `Work through due jobs: call next_job, do the job, call report_job, and repeat. Stop after ${maxJobs} jobs or when next_job returns no job. Save screenshots under ${outputDir}; files a job hands out are there too. End with a one-line summary of how many jobs you did and their results, without any personal details.`;

const evidenceIn = (work: string) => join(work, "evidence");
/** A private work folder for one run: screenshots and files a job hands out go in its evidence folder. */
function workFolder(prefix: string) {
  const work = mkdtempSync(join(tmpdir(), prefix));
  const outputDir = evidenceIn(work);
  mkdirSync(outputDir, { mode: 0o700 });
  return { work, outputDir };
}

/**
 * Everything one Claude Code run needs, started here or on the person's
 * computer: a work folder, the two MCP servers, the instructions, and one
 * argument list. The arguments allow only the two servers' named tools:
 * --restricted drops command-running tools and ignores the person's own
 * settings, hooks and plugins, dontAsk refuses anything not allowed instead
 * of asking, and no transcript is saved (on a host it would hold personal
 * details in plain text). `wrap` changes how each server starts (from the
 * host, through docker compose exec). A run in the container streams its
 * output, so the tokens of a run stopped at its time limit still count.
 */
function agentPlan(
  maxJobs: number,
  prefix: string,
  opts: { wrap?: (s: McpServer) => McpServer; run?: string; cdpEndpoint?: string; privacySignal?: boolean } = {},
) {
  const wrap = opts.wrap ?? ((s: McpServer) => s);
  const { work, outputDir } = workFolder(prefix);
  const servers = agentServers({
    actor: CLAUDE_CODE_ACTOR,
    outputDir,
    maxJobs,
    run: opts.run,
    cdpEndpoint: opts.cdpEndpoint,
    privacySignal: opts.privacySignal,
  });
  const mcp = { mcpServers: Object.fromEntries(Object.entries(servers).map(([k, s]) => [k, wrap(s)])) };
  const args = [
    "-p",
    runPrompt(maxJobs, outputDir),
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
    // On the host the person reads the one JSON answer; here each message streams, with its tokens.
    ...(opts.run ? ["--output-format", "stream-json", "--verbose"] : ["--output-format", "json"]),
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
    if (w.age < RUN_LIMIT_MINUTES * MINUTE_MS) {
      throw new PdError("agent_busy", "Another run from this computer is still going.");
    }
    rmSync(w.dir, { recursive: true, force: true });
  }
  await prepare(ctx);
  const due = countDue(ctx);
  if (due === 0) return { due };
  // The host script sets COMPOSE_FILE, since Claude Code runs in an empty folder.
  const plan = agentPlan(maxJobs, HOST_PREFIX, {
    wrap: (s) => viaCompose(s),
    privacySignal: resolveSetting(ctx, "agent.privacy_signal"),
  });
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

/** One argument for a POSIX shell, quoted when it needs to be. */
const shellQuote = (a: string) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replaceAll("'", "'\\''")}'`);

/** How a run starts docker compose exec from the person's computer. */
const viaCompose = (s: McpServer, composeFile?: string): McpServer => ({
  ...s,
  command: "docker",
  args: ["compose", ...(composeFile ? ["-f", composeFile] : []), "exec", "-T", "app", s.command, ...s.args],
});

/**
 * For an agent the person runs themselves (Codex, Gemini CLI, Cursor...):
 * the same two servers, started in the container through docker compose, so
 * the key, the data and the browser stay there. Broker Break can't limit an
 * agent it doesn't start, so the answer lists the tools to allow.
 */
export function externalAgentConfig(composeFile?: string) {
  const outputDir = join(tmpdir(), "pd-external-agent");
  mkdirSync(outputDir, { recursive: true, mode: 0o700 });
  const servers = agentServers({ actor: "external-agent", outputDir });
  const wrapped = Object.fromEntries(Object.entries(servers).map(([k, s]) => [k, viaCompose(s, composeFile)]));
  return {
    mcpServers: wrapped,
    allowTools: AGENT_TOOLS,
    codex: Object.entries(wrapped).map(([k, s]) =>
      ["codex", "mcp", "add", k, "--", s.command, ...s.args].map(shellQuote).join(" "),
    ),
    instructions:
      'Give your agent the output of "pd agent instructions" (or the file from Settings > AI agent) as its instructions.',
    prompt: runPrompt(10, outputDir),
  };
}

export async function runAgent(ctx: Context, opts: AgentRunOptions) {
  // Confirmation links become jobs; steps only a person can do are queued even when no agent job is due.
  const mail = opts.prepared ? null : await prepare(ctx, opts.dryRun);
  const due = countDue(ctx);
  if (due === 0) return { ran: false, reason: "Nothing is due.", due, ...(mail ? { mail } : {}) };
  if (resolveSetting(ctx, "agent.on_host")) {
    // The helper on the computer runs scripts/host-agent.sh, which asks pd for this same work.
    if (opts.dryRun) return { ran: false, reason: "The agent runs on your computer, through the helper.", due };
    const job = requestHostAgentRun(ctx);
    return job
      ? { ran: false, reason: "Asked the helper on your computer to run Claude Code.", due, helperJob: job.id }
      : {
          ran: false,
          reason:
            "The agent runs on your computer, but the helper there isn't running or is busy. It's asked again next hour.",
          due,
        };
  }
  const cfg = getAgentConfig(ctx);
  const engine = agentProvider(cfg.provider).engine;
  if (engine === "external") {
    return { ran: false, reason: "You run your own agent (Settings > AI agent), so the app doesn't start one.", due };
  }
  return engine === "claude-code" ? runClaudeCode(ctx, cfg, opts, due) : runOwnLoop(ctx, opts, due);
}

const limitMinutes = (opts: AgentRunOptions) => opts.timeoutMinutes ?? RUN_LIMIT_MINUTES;
const watch = (opts: AgentRunOptions) =>
  watchRun({
    limitMs: limitMinutes(opts) * MINUTE_MS,
    stuckMs: (opts.stuckMinutes ?? RUN_STUCK_MINUTES) * MINUTE_MS,
  });

/** OpenAI, Gemini, OpenRouter and any OpenAI-compatible API, through pd's own loop. */
async function runOwnLoop(ctx: Context, opts: AgentRunOptions, due: number) {
  if (opts.dryRun) {
    // Like Claude's dry run: what would run, without needing the key.
    const cfg = checkAgentConfig(getAgentConfig(ctx));
    return {
      ran: false,
      dryRun: true,
      due,
      provider: cfg.provider,
      model: cfg.model,
      tools: Object.values(AGENT_TOOLS).flat(),
    };
  }
  const s = loopSettings(ctx);
  const { work, outputDir } = workFolder(WORK_PREFIX);
  const actor = `${s.provider.id}-agent`;
  const usage = emptyUsage();
  const { run, log } = beginRun(ctx, { actor, provider: s.provider.id, model: s.model });
  const watching = watch(opts);
  const release = run ? onRunStop(run, () => watching.end("stopped")) : () => {};
  let outcome: RunOutcome = "error";
  let failure: string | undefined;
  let host: HostBrowser | null = null;
  try {
    host = await openHostBrowser(ctx, { minutes: limitMinutes(opts), log });
    host?.noteIn(outputDir);
    host?.onGone(() => watching.end("browser_closed"));
    watching.active();
    const summary = await runLoop({
      servers: agentServers({
        actor,
        outputDir,
        maxJobs: opts.maxJobs,
        run,
        cdpEndpoint: host?.endpoint,
        privacySignal: resolveSetting(ctx, "agent.privacy_signal"),
      }),
      allowed: AGENT_TOOLS,
      system: agentInstructions(),
      prompt: runPrompt(opts.maxJobs, outputDir),
      model: s,
      maxTurns: opts.maxJobs * TURNS_PER_JOB,
      signal: watching.signal,
      onStep: watching.active,
      // No model credentials reach the tools' processes.
      env: serverEnv(),
      usage,
      log,
    });
    const ended = watching.reason();
    outcome = ended ?? "ok";
    return {
      ran: true,
      ...endedAs(ended),
      provider: s.provider.id,
      model: s.model,
      dueBefore: due,
      dueAfter: countDue(ctx),
      summary,
    };
  } catch (e) {
    const ended = watching.reason();
    if (!ended) {
      failure = (e as Error).message;
      throw e;
    }
    outcome = ended;
    return {
      ran: true,
      ...endedAs(ended),
      provider: s.provider.id,
      dueBefore: due,
      dueAfter: countDue(ctx),
    };
  } finally {
    watching.done();
    release();
    await host?.close();
    noteBrowserTrouble(log, outputDir);
    rmSync(work, { recursive: true, force: true });
    endRun(ctx, run, log, { usage, outcome }, failure);
  }
}

/**
 * Puts it in the run's log when the browser couldn't turn down sites'
 * permission requests or send the privacy signal, when it was kept off the
 * home network, and which ad walls it hid.
 */
function noteBrowserTrouble(log: RunLog | undefined, outputDir: string) {
  try {
    const notes = [permissionNote, privacySignalNote, homeNetworkNote].map((note) => note(outputDir));
    for (const n of [...notes, ...wallNotes(outputDir)]) if (n) log?.note(n.summary, n.body);
  } catch (e) {
    console.error("agent: couldn't read the browser's notes:", (e as Error).message);
  }
}

/**
 * Records a run as it starts, with its log. A failure to record never stops
 * the run; its tokens and log just aren't kept.
 */
function beginRun(ctx: Context, r: Parameters<typeof startAgentRun>[1]) {
  try {
    pruneRunLogs(ctx);
    const run = startAgentRun(ctx, r);
    const log = new RunLog(ctx, run);
    log.note(`Started with ${r.provider}${r.model ? ` (${r.model})` : ""}`);
    return { run, log };
  } catch (e) {
    console.error("agent: couldn't record the run:", (e as Error).message);
    return { run: undefined, log: undefined };
  }
}

const END_NOTES: Record<RunOutcome, string> = {
  ok: "Finished",
  timeout: "Reached its time limit and was stopped",
  stopped: "Stopped by a person",
  stuck: `Nothing happened for ${RUN_STUCK_MINUTES} minutes, so the run was ended and its browser closed`,
  browser_closed: "Chrome on your computer closed before the run was done, so the run ended",
  error: "Ended with an error",
};

/** Records how a run ended and its tokens. */
function endRun(
  ctx: Context,
  run: string | undefined,
  log: RunLog | undefined,
  r: Parameters<typeof finishAgentRun>[2],
  detail?: string,
) {
  if (!run) return;
  log?.note(END_NOTES[r.outcome], detail);
  try {
    finishAgentRun(ctx, run, r);
  } catch (e) {
    console.error("agent: couldn't record the run's token use:", (e as Error).message);
  }
}

/** This process's environment without any model endpoint or credential. */
const serverEnv = (): Record<string, string> =>
  Object.fromEntries(
    Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined && !isModelVar(e[0])),
  );

/** Claude or Ollama, through Claude Code. */
async function runClaudeCode(ctx: Context, cfg: AgentConfig, opts: AgentRunOptions, due: number) {
  const privacySignal = resolveSetting(ctx, "agent.privacy_signal");
  if (opts.dryRun) {
    const { work, args } = claudeCommand(opts, { privacySignal }, []);
    rmSync(work, { recursive: true, force: true });
    return { ran: false, dryRun: true, due, command: args.map((a) => (a.length > 120 ? `${a.slice(0, 117)}...` : a)) };
  }
  const model = claudeCodeModel(cfg, agentKey(ctx));
  const { run, log } = beginRun(ctx, { actor: CLAUDE_CODE_ACTOR, provider: cfg.provider, model: cfg.model });
  const watching = watch(opts);
  const release = run ? onRunStop(run, () => watching.end("stopped")) : () => {};
  let usage = emptyUsage();
  let costUsd: number | null = null;
  let outcome: RunOutcome = "error";
  let failure: string | undefined;
  let host: HostBrowser | null = null;
  let work: string | undefined;
  try {
    // Opened before the servers are written, since the browser's server is told where Chrome is.
    host = await openHostBrowser(ctx, { minutes: limitMinutes(opts), log });
    const command = claudeCommand(opts, { run, cdpEndpoint: host?.endpoint, privacySignal }, model.args);
    work = command.work;
    host?.noteIn(evidenceIn(work));
    host?.onGone(() => watching.end("browser_closed"));
    watching.active();
    const proc = Bun.spawn(command.args, {
      cwd: work,
      // Only the chosen model's credential: a Claude token in the environment must not reach Ollama, or the reverse.
      env: { ...serverEnv(), ...model.env, DISABLE_AUTOUPDATER: "1" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    // Each line is logged as it arrives, so the dashboard can follow the run.
    const tap = claudeStreamTap(log);
    let err = "";
    const exitCode = await followProcess(proc, watching.signal, {
      stdout: (text) => {
        watching.active();
        tap.push(text);
      },
      stderr: (text) => {
        err += text;
      },
    });
    tap.end();
    // A run stopped early has no final answer, but its messages so far carry their tokens.
    const read = tap.read();
    usage = read.usage;
    const final = read.result;
    // Claude Code prices every model as Claude, so its figure means nothing for Ollama.
    if (cfg.provider === "claude" && typeof final?.total_cost_usd === "number") costUsd = final.total_cost_usd;
    const summary = final
      ? { result: final.result, turns: final.num_turns, costUsd: final.total_cost_usd, isError: final.is_error }
      : tap.out.trim().slice(-2000);
    const ended = watching.reason();
    outcome = ended ?? (exitCode === 0 ? "ok" : "error");
    if (outcome === "error") failure = err.slice(-2000);
    return {
      ran: true,
      exitCode,
      ...endedAs(ended),
      dueBefore: due,
      dueAfter: countDue(ctx),
      summary,
      ...(exitCode !== 0 ? { stderr: err.slice(-2000) } : {}),
    };
  } catch (e) {
    failure = (e as Error).message;
    throw e;
  } finally {
    watching.done();
    release();
    await host?.close();
    if (work) {
      noteBrowserTrouble(log, evidenceIn(work));
      // Screenshots were sealed into the vault by report_job; anything left here is removed.
      rmSync(work, { recursive: true, force: true });
    }
    endRun(ctx, run, log, { usage, costUsd, outcome }, failure);
  }
}

/** Claude Code's command line for one run in the container, with the files it names written to its work folder. */
function claudeCommand(
  opts: AgentRunOptions,
  plan: { run?: string; cdpEndpoint?: string; privacySignal: boolean },
  modelArgs: string[],
) {
  const { work, parts } = agentPlan(opts.maxJobs, WORK_PREFIX, plan);
  const files: Record<string, string> = { [SYSTEM_FILE]: join(work, "system.md"), [MCP_FILE]: join(work, "mcp.json") };
  writeFileSync(files[SYSTEM_FILE]!, parts.system);
  writeFileSync(files[MCP_FILE]!, parts.mcp);
  return {
    work,
    args: [opts.claude ?? "claude", ...parts.args.split("\n").map((a) => files[a] ?? a), ...modelArgs],
  };
}
