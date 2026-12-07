import { audit, requirePerson } from "./audit";
import type { Context } from "./context";
import type { Db, Tx } from "./db";
import { PdError } from "./errors";
import { newId } from "./ids";
import { readSecret } from "./secrets";
import { deleteSetting, getSetting, setSetting } from "./settings";
import { resolveSetting } from "./settings-keys";

/**
 * Which AI does the agent's searching and form-filling. Every provider gets
 * the same two tools (the job list and the headless browser) and the same
 * limits; only where the model runs changes, and so who sees the details a
 * job hands out and the pages the browser reads.
 *
 * - claude-code: Claude Code runs in the container (Claude, or a local model through Ollama).
 * - responses / chat: pd's own agent loop talks to the provider's API directly
 *   (OpenAI's Responses API; the Chat Completions API most others speak).
 * - external: the person runs their own MCP agent; the app starts no runs.
 */
export type AgentEngine = "claude-code" | "responses" | "chat" | "external";

export interface AgentProvider {
  id: string;
  name: string;
  /** What it covers, for a picker. */
  blurb: string;
  engine: AgentEngine;
  /** Fixed API address; providers without one take a base URL. */
  baseUrl?: string;
  /** Example for the base URL field. */
  baseUrlHint?: string;
  /** "required", "optional" or "none". */
  key: "required" | "optional" | "none";
  keyHint?: string;
  /** Example model id. Models change often, so it's only a hint. */
  modelHint?: string;
  modelRequired: boolean;
  /** Who sees job details and pages, in a few words. Custom endpoints work it out from the URL. */
  sees: string;
  /** Where the model runs: a cloud company, this computer, either (by address), or up to the person's own agent. */
  where: "cloud" | "local" | "either" | "agent";
  /** Takes an API address (providers without a fixed one). */
  takesUrl?: boolean;
  /** Where to get a key or set it up. */
  docs?: string;
}

export const AGENT_PROVIDERS = [
  {
    id: "claude",
    name: "Claude",
    blurb: "Claude Code with your Claude plan or an Anthropic API key.",
    engine: "claude-code",
    key: "optional",
    keyHint: 'A token from "claude setup-token", or an Anthropic API key (sk-ant-api...)',
    modelHint: "leave empty for Claude Code's default",
    modelRequired: false,
    sees: "Anthropic",
    where: "cloud",
    docs: "https://code.claude.com/docs/en/setup",
  },
  {
    id: "openai",
    name: "ChatGPT (OpenAI)",
    blurb: "OpenAI's GPT models with an OpenAI API key. A ChatGPT subscription isn't an API key.",
    engine: "responses",
    baseUrl: "https://api.openai.com/v1",
    key: "required",
    keyHint: "An API key from platform.openai.com (sk-...)",
    modelHint: "gpt-6-luna",
    modelRequired: true,
    sees: "OpenAI",
    where: "cloud",
    docs: "https://platform.openai.com/api-keys",
  },
  {
    id: "gemini",
    name: "Gemini (Google)",
    blurb: "Google's Gemini models with a Gemini API key.",
    engine: "chat",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    key: "required",
    keyHint: "An API key from Google AI Studio",
    modelHint: "gemini-3.8-flash",
    modelRequired: true,
    sees: "Google",
    where: "cloud",
    docs: "https://aistudio.google.com/apikey",
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    blurb: "One key for hundreds of models from many companies.",
    engine: "chat",
    baseUrl: "https://openrouter.ai/api/v1",
    key: "required",
    keyHint: "An API key from openrouter.ai (sk-or-...)",
    modelHint: "google/gemini-3.8-flash",
    modelRequired: true,
    sees: "OpenRouter, and the company that runs the model you pick",
    where: "cloud",
    docs: "https://openrouter.ai/keys",
  },
  {
    id: "ollama",
    name: "Ollama (on this computer)",
    blurb: "A model running on your own computer. Nothing goes to an AI company.",
    engine: "claude-code",
    baseUrlHint: "http://host.docker.internal:11434",
    key: "none",
    modelHint: "qwen3.5",
    modelRequired: true,
    sees: "Nobody else: the model runs on your computer",
    where: "local",
    takesUrl: true,
    docs: "https://docs.ollama.com",
  },
  {
    id: "custom",
    name: "Any OpenAI-compatible API",
    blurb: "Groq, Mistral, DeepSeek, xAI, Together, Azure OpenAI, or a local server like LM Studio, vLLM or llama.cpp.",
    engine: "chat",
    baseUrlHint: "https://api.example.com/v1 or http://host.docker.internal:1234/v1",
    key: "optional",
    keyHint: "The service's API key, if it needs one",
    modelHint: "the model id the service lists",
    modelRequired: true,
    sees: "Whoever runs that address",
    where: "either",
    takesUrl: true,
  },
  {
    id: "external",
    name: "Your own agent (MCP)",
    blurb:
      "Codex, Gemini CLI, Cursor, Goose or any agent that speaks MCP, started by you. The app stops starting its own runs.",
    engine: "external",
    key: "none",
    modelRequired: false,
    sees: "Whatever service your agent uses",
    where: "agent",
  },
] as const satisfies readonly AgentProvider[];

export type AgentProviderId = (typeof AGENT_PROVIDERS)[number]["id"];

export interface AgentConfig {
  provider: AgentProviderId;
  model?: string;
  baseUrl?: string;
}

const CONFIG_KEY = "agent.provider";
const KEY_KEY = "agent.api_key";
const KEY_CONTEXT = "agent.api_key";
/** Setups saved before, to switch back to. Each keeps its own sealed key. */
const SAVED_KEY = "agent.saved";
const MAX_SAVED = 20;

interface SavedAgent extends AgentConfig {
  id: string;
  keySealed?: string;
  savedAt: string;
}

const sameSetup = (a: AgentConfig, b: AgentConfig) =>
  a.provider === b.provider && (a.model ?? "") === (b.model ?? "") && (a.baseUrl ?? "") === (b.baseUrl ?? "");
const sameEndpoint = (a: AgentConfig, b: AgentConfig) =>
  a.provider === b.provider && (a.baseUrl ?? "") === (b.baseUrl ?? "");
const savedAgents = (db: Db | Tx) => getSetting<SavedAgent[]>(db, SAVED_KEY) ?? [];

export function agentProvider(id: string): AgentProvider {
  const p = AGENT_PROVIDERS.find((x) => x.id === id);
  if (!p) {
    throw new PdError("unknown_provider", `"${id}" isn't a provider.`, {
      allowed: AGENT_PROVIDERS.map((x) => x.id),
    });
  }
  return p;
}

/** This computer, Docker's name for it, private IPv4 and IPv6 ranges, single-label and .local names. */
const LOCAL_HOST =
  /^(localhost|127\.\d+\.\d+\.\d+|host\.docker\.internal|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|\[(::1|f[cd][0-9a-f]{0,2}:[0-9a-f:.]*|fe80:[0-9a-f:.]*)\]|[a-z0-9-]+|[a-z0-9.-]+\.local)$/i;

/** Whether an API address is on this computer or the home network (by its name, not by lookup). */
export function isLocalAddress(url: string): boolean {
  return LOCAL_HOST.test(new URL(url).hostname);
}

/** Who sees job details and pages with this setup, in a few words. */
export function whoSees(cfg: AgentConfig): string {
  const p = agentProvider(cfg.provider);
  if (p.where !== "either" || !cfg.baseUrl) return p.sees;
  const host = new URL(cfg.baseUrl).host;
  return isLocalAddress(cfg.baseUrl) ? `Nobody else: ${host} is on your computer or network` : `Whoever runs ${host}`;
}

/** Checks a setup and fills in fixed addresses. Throws agent_not_configured with what to fix. */
export function checkAgentConfig(cfg: AgentConfig): AgentConfig & { baseUrl?: string } {
  const p = agentProvider(cfg.provider);
  const model = cfg.model?.trim() || undefined;
  // A fixed address can't be changed, and providers without an address field keep none.
  const baseUrl = p.baseUrl ?? (p.takesUrl ? cfg.baseUrl?.trim().replace(/\/+$/, "") || undefined : undefined);
  const fail = (m: string, field: "model" | "baseUrl") => {
    throw new PdError("agent_not_configured", m, { field });
  };
  if (p.modelRequired && !model) fail(`${p.name} needs a model, like ${p.modelHint}.`, "model");
  if (model && (model.length > 200 || /\s/.test(model))) fail("A model id has no spaces.", "model");
  if (p.takesUrl && !baseUrl) {
    fail(`${p.name} needs the API's address, like ${p.baseUrlHint}.`, "baseUrl");
  }
  const url = baseUrl && URL.canParse(baseUrl) ? new URL(baseUrl) : null;
  // No sign-in or query in the address: it's shown on screen and has paths added to it.
  if (baseUrl && (!url || !/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash)) {
    fail(`The address should look like ${p.baseUrlHint ?? "https://api.example.com/v1"}.`, "baseUrl");
  }
  // The point of Ollama here is keeping personal details off other servers.
  if (p.where === "local" && (/(^|[-:])cloud$/i.test(model ?? "") || !isLocalAddress(baseUrl!))) {
    fail(
      "Use Ollama running on your own computer or network, not an Ollama cloud model or another server.",
      /(^|[-:])cloud$/i.test(model ?? "") ? "model" : "baseUrl",
    );
  }
  if (baseUrl && new URL(baseUrl).protocol === "http:" && !isLocalAddress(baseUrl)) {
    // The key and every job's details would cross the internet unencrypted.
    fail("Use https for an API that isn't on your computer or home network.", "baseUrl");
  }
  return { provider: p.id as AgentProviderId, ...(model ? { model } : {}), ...(baseUrl ? { baseUrl } : {}) };
}

/**
 * The agent setup: what was chosen in the dashboard or with "pd agent use",
 * else what compose.yaml's PD_OLLAMA_URL and PD_AGENT_MODEL say (installs
 * from before the choice existed), else Claude.
 */
export function getAgentConfig(
  ctx: Context,
  env: Record<string, string | undefined> = process.env,
): AgentConfig & { source: "settings" | "environment" | "default" } {
  const saved = getSetting<AgentConfig>(ctx.db, CONFIG_KEY);
  if (saved) return { ...saved, source: "settings" };
  const model = env.PD_AGENT_MODEL?.trim() || undefined;
  const ollama = env.PD_OLLAMA_URL?.trim();
  if (ollama) return { provider: "ollama", baseUrl: ollama, model, source: "environment" };
  return { provider: "claude", ...(model ? { model } : {}), source: model ? "environment" : "default" };
}

const sealedKey = (ctx: Context) => getSetting<string>(ctx.db, KEY_KEY);

/** Claude's credential from before the dashboard choice: the environment, else secrets/claude_token. */
function legacyClaudeCredential(env: Record<string, string | undefined>): string {
  return (
    env.CLAUDE_CODE_OAUTH_TOKEN?.trim() ||
    env.ANTHROPIC_API_KEY?.trim() ||
    readSecret("claude_token", { fileVar: "PD_CLAUDE_TOKEN_FILE" }, env)
  );
}

/** The API key or token for the current provider: the saved one, else (Claude only) secrets/claude_token. */
export function agentKey(ctx: Context, env: Record<string, string | undefined> = process.env): string {
  const sealed = sealedKey(ctx);
  if (sealed) return ctx.vault.open(sealed, KEY_CONTEXT);
  return getAgentConfig(ctx, env).provider === "claude" ? legacyClaudeCredential(env) : "";
}

/** Whether there's a key, without decrypting it (the dashboard asks often). */
function hasAgentKey(ctx: Context, cfg: AgentConfig, env: Record<string, string | undefined>): boolean {
  return Boolean(sealedKey(ctx)) || (cfg.provider === "claude" && Boolean(legacyClaudeCredential(env)));
}

/** Why the agent can't run with the current setup, or null when it can. */
export function agentProblem(ctx: Context, env: Record<string, string | undefined> = process.env): string | null {
  const cfg = getAgentConfig(ctx, env);
  try {
    checkAgentConfig(cfg);
  } catch (e) {
    return (e as Error).message;
  }
  const p = agentProvider(cfg.provider);
  const hasKey = hasAgentKey(ctx, cfg, env);
  if (resolveSetting(ctx, "agent.on_host")) {
    // On the person's computer, Claude Code uses their own login, and Ollama their own address.
    if (p.engine === "claude-code") return null;
    return '"Run the agent on my computer" is for Claude Code; turn it off to use this provider.';
  }
  if (cfg.provider === "claude" && !hasKey) {
    return 'No Claude token. Paste one from "claude setup-token" here, or put it in secrets/claude_token.';
  }
  if (p.key === "required" && !hasKey) return `${p.name} needs an API key.`;
  return null;
}

/** The setup for a screen: every provider, the current choice, and who sees what. Never the key. */
export function describeAgent(ctx: Context, env: Record<string, string | undefined> = process.env) {
  const cfg = getAgentConfig(ctx, env);
  const p = agentProvider(cfg.provider);
  return {
    providers: AGENT_PROVIDERS,
    /** Setups saved before, newest first, without their keys. */
    saved: savedAgents(ctx.db).map(({ keySealed, ...a }) => ({
      id: a.id,
      provider: a.provider,
      model: a.model,
      baseUrl: a.baseUrl,
      savedAt: a.savedAt,
      name: agentProvider(a.provider).name,
      hasKey: Boolean(keySealed),
      sees: whoSees(a),
      inUse: sameSetup(a, cfg) && cfg.source === "settings",
    })),
    current: {
      ...cfg,
      name: p.name,
      engine: p.engine,
      hasKey: hasAgentKey(ctx, cfg, env),
      keySaved: Boolean(sealedKey(ctx)),
      sees: URL.canParse(cfg.baseUrl ?? "") || !cfg.baseUrl ? whoSees(cfg) : p.sees,
      onHost: resolveSetting(ctx, "agent.on_host"),
      problem: agentProblem(ctx, env),
    },
  };
}

export interface AgentSetup extends AgentConfig {
  /** A new key. Left out keeps the saved one when the provider stays the same. */
  apiKey?: string;
  /** Remove the saved key. */
  clearKey?: boolean;
}

/**
 * Saves the agent setup. Only a person may change it: an agent talked into
 * pointing itself at another address would send that address every job.
 * Switching provider drops the saved key unless a new one comes with it, so
 * one company's key is never sent to another.
 */
export function setAgentConfig(ctx: Context, setup: AgentSetup) {
  requirePerson(ctx.actor, "change the agent's provider");
  const cfg = checkAgentConfig(setup);
  const before = getAgentConfig(ctx);
  const apiKey = setup.apiKey?.trim();
  if (apiKey && (apiKey.length > 4096 || /\s/.test(apiKey))) {
    throw new PdError("agent_not_configured", "That doesn't look like an API key.", { field: "apiKey" });
  }
  if (apiKey && agentProvider(cfg.provider).key === "none") {
    throw new PdError("agent_not_configured", `${agentProvider(cfg.provider).name} doesn't use a key.`, {
      field: "apiKey",
    });
  }
  const moved = !sameEndpoint(before, cfg);
  ctx.db.transaction((tx) => {
    // The setup being left is kept to switch back to (one saved before the list existed, too).
    if (before.source === "settings") remember(tx, before, getSetting<string>(tx, KEY_KEY));
    // Removing the key removes it from every saved setup for this provider and address.
    if (setup.clearKey) forgetKeys(tx, cfg);
    setSetting(tx, CONFIG_KEY, cfg);
    // Moving to a provider and address saved before takes that setup's key back, never another's.
    const earlierKey = savedAgents(tx).find((a) => sameEndpoint(a, cfg) && a.keySealed)?.keySealed;
    if (apiKey) setSetting(tx, KEY_KEY, ctx.vault.seal(apiKey, KEY_CONTEXT));
    else if (setup.clearKey) deleteSetting(tx, KEY_KEY);
    else if (moved && earlierKey) setSetting(tx, KEY_KEY, earlierKey);
    else if (moved) deleteSetting(tx, KEY_KEY);
    remember(tx, cfg, getSetting<string>(tx, KEY_KEY));
    audit(tx, ctx.actor, "agent.setup", "settings", CONFIG_KEY, {
      provider: cfg.provider,
      model: cfg.model ?? null,
      keyChanged: Boolean(apiKey) || Boolean(setup.clearKey) || moved,
    });
  });
  return describeAgent(ctx).current;
}

/** Adds or refreshes a setup in the saved list, newest first. */
function remember(tx: Tx, setup: AgentConfig, keySealed: string | undefined) {
  const cfg: AgentConfig = {
    provider: setup.provider,
    ...(setup.model ? { model: setup.model } : {}),
    ...(setup.baseUrl ? { baseUrl: setup.baseUrl } : {}),
  };
  const list = savedAgents(tx);
  const old = list.find((a) => sameSetup(a, cfg));
  const entry: SavedAgent = {
    ...cfg,
    id: old?.id ?? newId("agt"),
    ...(keySealed ? { keySealed } : {}),
    savedAt: new Date().toISOString(),
  };
  setSetting(tx, SAVED_KEY, [entry, ...list.filter((a) => a !== old)].slice(0, MAX_SAVED));
}

function forgetKeys(tx: Tx, cfg: AgentConfig) {
  setSetting(
    tx,
    SAVED_KEY,
    savedAgents(tx).map(({ keySealed, ...a }) =>
      sameEndpoint(a, cfg) ? a : { ...a, ...(keySealed ? { keySealed } : {}) },
    ),
  );
}

function findSaved(ctx: Context, id: string): SavedAgent {
  const a = savedAgents(ctx.db).find((x) => x.id === id);
  if (!a) throw new PdError("agent_not_found", "No saved setup with that id.");
  return a;
}

/** Switches to a saved setup, with its own key. Only a person may (see setAgentConfig). */
export function useSavedAgent(ctx: Context, id: string) {
  requirePerson(ctx.actor, "change the agent's provider");
  const a = findSaved(ctx, id);
  const cfg = checkAgentConfig(a);
  const before = getAgentConfig(ctx);
  ctx.db.transaction((tx) => {
    if (before.source === "settings") remember(tx, before, getSetting<string>(tx, KEY_KEY));
    setSetting(tx, CONFIG_KEY, cfg);
    if (a.keySealed) setSetting(tx, KEY_KEY, a.keySealed);
    else deleteSetting(tx, KEY_KEY);
    remember(tx, cfg, a.keySealed);
    audit(tx, ctx.actor, "agent.setup", "settings", CONFIG_KEY, {
      provider: cfg.provider,
      model: cfg.model ?? null,
      keyChanged: true,
      saved: true,
    });
  });
  return describeAgent(ctx).current;
}

/** Forgets a saved setup and its key. The setup in use stays as it is. */
export function forgetSavedAgent(ctx: Context, id: string) {
  requirePerson(ctx.actor, "change the agent's provider");
  findSaved(ctx, id);
  setSetting(
    ctx.db,
    SAVED_KEY,
    savedAgents(ctx.db).filter((a) => a.id !== id),
  );
  audit(ctx.db, ctx.actor, "agent.forget", "settings", SAVED_KEY, {});
  return { forgotten: id };
}
