import { agentKey, agentProblem, agentProvider, checkAgentConfig, getAgentConfig } from "./agent-config";
import type { Context } from "./context";
import { PdError } from "./errors";
import type { TurnUsage } from "./usage";

/**
 * pd's own agent loop talks to a model through one of two wire formats:
 * OpenAI's Responses API, or the Chat Completions API that Gemini,
 * OpenRouter, Groq, Mistral, DeepSeek, xAI, LM Studio, vLLM, llama.cpp and
 * most others speak. Each session keeps its own history in the provider's
 * shape, so provider-specific fields (reasoning, thought signatures) go back
 * as they came.
 *
 * Privacy: requests carry the agent's instructions, the tool results (the
 * details a job hands out, the pages the browser reads) and nothing else.
 * OpenAI is asked not to store responses (store: false).
 */

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}
export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}
export interface ModelTurn {
  text: string;
  calls: ToolCall[];
  /** Null when the server didn't say (some local servers don't). */
  usage: TurnUsage | null;
}
export interface ModelSession {
  send(signal?: AbortSignal): Promise<ModelTurn>;
  addResults(results: { id: string; output: string }[]): void;
}
export interface SessionOptions {
  engine: "chat" | "responses";
  baseUrl: string;
  apiKey: string;
  model: string;
  system: string;
  prompt: string;
  tools: ToolSpec[];
  /** Tool results kept in full; older ones are cut, since pages are long and every turn resends them. */
  keepResults?: number;
  fetch?: typeof fetch;
  /** Waits between retries (tests pass a no-op). */
  sleep?: (ms: number) => Promise<void>;
}

interface ChatToolCall {
  id: string;
  function?: { name?: string; arguments?: string };
}
interface ChatMessage {
  role: string;
  content?: unknown;
  tool_call_id?: string;
  tool_calls?: ChatToolCall[];
  reasoning_details?: unknown;
}
interface ChatResponse {
  choices?: { message?: ChatMessage }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
}
/** An item of a Responses API input or output; other fields go back as they came. */
interface ResponseItem {
  type?: string;
  role?: string;
  content?: unknown;
  call_id?: string;
  name?: string;
  arguments?: string;
  output?: string;
}
interface ResponsesResponse {
  output?: ResponseItem[];
  usage?: { input_tokens?: number; output_tokens?: number; input_tokens_details?: { cached_tokens?: number } };
}

const KEEP_RESULTS = 6;
const MAX_RESULT_CHARS = 60_000;
const CUT = "[An earlier tool result, removed to save space.]";
const RETRIES = 4;

/** JSON Schema keywords every provider accepts; the rest (like $schema, which Gemini refuses) are dropped. */
const SCHEMA_KEYS = new Set([
  "type",
  "description",
  "properties",
  "required",
  "items",
  "enum",
  "minimum",
  "maximum",
  "minLength",
  "maxLength",
  "anyOf",
]);

export function portableSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema)) {
    if (!SCHEMA_KEYS.has(k)) continue;
    if (k === "properties" && v && typeof v === "object") {
      out[k] = Object.fromEntries(Object.entries(v).map(([name, s]) => [name, portableSchema(s)]));
    } else if (k === "items") out[k] = portableSchema(v);
    else if (k === "anyOf" && Array.isArray(v)) out[k] = v.map(portableSchema);
    else out[k] = v;
  }
  if (out.type === "object" && !out.properties) out.properties = {};
  return out;
}

const clip = (s: string) =>
  s.length > MAX_RESULT_CHARS ? `${s.slice(0, MAX_RESULT_CHARS)}\n[Cut: the rest was too long.]` : s;

/** Calls the API, retrying rate limits, server errors and dropped connections. */
async function post<T>(opts: SessionOptions, path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const doFetch = opts.fetch ?? fetch;
  const sleep = opts.sleep ?? Bun.sleep;
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await doFetch(`${opts.baseUrl}${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {}),
        },
        body: JSON.stringify(body),
        signal,
      });
    } catch (e) {
      if (signal?.aborted || attempt >= RETRIES) {
        throw new PdError("agent_api_error", `Couldn't reach ${new URL(opts.baseUrl).host}: ${(e as Error).message}`);
      }
      await sleep(2000 * 2 ** attempt);
      continue;
    }
    if (res.ok) {
      try {
        return (await res.json()) as T;
      } catch {
        throw new PdError(
          "agent_api_error",
          `${new URL(opts.baseUrl).host} didn't answer with JSON. Check the address; it usually ends in /v1.`,
        );
      }
    }
    const retryable = res.status === 429 || res.status >= 500;
    if (retryable && attempt < RETRIES) {
      const after = Number(res.headers.get("retry-after"));
      await sleep(Math.min(60_000, after > 0 ? after * 1000 : 2000 * 2 ** attempt));
      continue;
    }
    // The provider's own message (a bad key, an unknown model) is what the person needs to see.
    const text = await res.text().catch(() => "");
    let message = text;
    try {
      const j = JSON.parse(text);
      message = j.error?.message ?? (Array.isArray(j) ? j[0]?.error?.message : undefined) ?? j.message ?? text;
    } catch {
      /* plain text */
    }
    throw new PdError(
      "agent_api_error",
      `${new URL(opts.baseUrl).host} answered ${res.status}: ${String(message).slice(0, 300)}`,
      { status: res.status },
    );
  }
}

/** Cuts all but the last `keep` tool results, in place. */
function cutOld<T>(items: T[], isResult: (i: T) => boolean, cut: (i: T) => void, keep: number) {
  const results = items.filter(isResult);
  for (const r of results.slice(0, Math.max(0, results.length - keep))) cut(r);
}

function chatSession(opts: SessionOptions): ModelSession {
  const messages: ChatMessage[] = [
    { role: "system", content: opts.system },
    { role: "user", content: opts.prompt },
  ];
  const tools = opts.tools.map((t) => ({
    type: "function",
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
  return {
    async send(signal) {
      cutOld(
        messages,
        (m) => m.role === "tool",
        (m) => {
          m.content = CUT;
        },
        opts.keepResults ?? KEEP_RESULTS,
      );
      const data = await post<ChatResponse>(
        opts,
        "/chat/completions",
        { model: opts.model, messages, ...(tools.length ? { tools } : {}) },
        signal,
      );
      const message = data.choices?.[0]?.message;
      if (!message) throw new PdError("agent_api_error", "The model's answer was empty.");
      // Back goes what every provider accepts (some refuse others' extra fields). Tool calls go whole:
      // Gemini keeps its thought signatures in them. OpenRouter's reasoning_details carry a model's reasoning.
      messages.push({
        role: "assistant",
        content: message.content ?? null,
        ...(message.tool_calls?.length ? { tool_calls: message.tool_calls } : {}),
        ...(message.reasoning_details ? { reasoning_details: message.reasoning_details } : {}),
      });
      return {
        text: typeof message.content === "string" ? message.content : "",
        calls: (message.tool_calls ?? []).map((c) => ({
          id: c.id,
          name: c.function?.name ?? "",
          arguments: c.function?.arguments ?? "{}",
        })),
        usage: data.usage
          ? {
              input: data.usage.prompt_tokens ?? 0,
              output: data.usage.completion_tokens ?? 0,
              cached: data.usage.prompt_tokens_details?.cached_tokens ?? 0,
            }
          : null,
      };
    },
    addResults(results) {
      for (const r of results) messages.push({ role: "tool", tool_call_id: r.id, content: clip(r.output) });
    },
  };
}

function responsesSession(opts: SessionOptions): ModelSession {
  const input: ResponseItem[] = [{ role: "user", content: opts.prompt }];
  const tools = opts.tools.map((t) => ({
    type: "function",
    name: t.name,
    description: t.description,
    parameters: t.parameters,
    strict: false,
  }));
  // Reasoning models hand back their reasoning encrypted, for the next turn; others refuse the request for it.
  let withReasoning = true;
  const request = (signal?: AbortSignal) =>
    post<ResponsesResponse>(
      opts,
      "/responses",
      {
        model: opts.model,
        instructions: opts.system,
        input,
        ...(tools.length ? { tools } : {}),
        // Nothing kept on OpenAI's side.
        store: false,
        ...(withReasoning ? { include: ["reasoning.encrypted_content"] } : {}),
      },
      signal,
    );
  return {
    async send(signal) {
      cutOld(
        input,
        (i) => i.type === "function_call_output",
        (i) => {
          i.output = CUT;
        },
        opts.keepResults ?? KEEP_RESULTS,
      );
      let data: ResponsesResponse;
      try {
        data = await request(signal);
      } catch (e) {
        const refused =
          e instanceof PdError && e.details?.status === 400 && /encrypt|reasoning|include/i.test(e.message);
        if (!withReasoning || !refused) throw e;
        withReasoning = false;
        data = await request(signal);
      }
      const output = data.output ?? [];
      input.push(...output);
      return {
        text: output
          .filter((i) => i.type === "message")
          .flatMap((i) => (Array.isArray(i.content) ? (i.content as { type?: string; text?: string }[]) : []))
          .filter((c) => c.type === "output_text")
          .map((c) => c.text ?? "")
          .join(""),
        calls: output
          .filter((i) => i.type === "function_call")
          .map((i) => ({ id: i.call_id ?? "", name: i.name ?? "", arguments: i.arguments ?? "{}" })),
        usage: data.usage
          ? {
              input: data.usage.input_tokens ?? 0,
              output: data.usage.output_tokens ?? 0,
              cached: data.usage.input_tokens_details?.cached_tokens ?? 0,
            }
          : null,
      };
    },
    addResults(results) {
      for (const r of results) input.push({ type: "function_call_output", call_id: r.id, output: clip(r.output) });
    },
  };
}

export function modelSession(opts: SessionOptions): ModelSession {
  return opts.engine === "responses" ? responsesSession(opts) : chatSession(opts);
}

/** The current setup, ready for pd's own loop. Throws when it's for another engine or isn't complete. */
export function loopSettings(ctx: Context, env: Record<string, string | undefined> = process.env) {
  const cfg = checkAgentConfig(getAgentConfig(ctx, env));
  const p = agentProvider(cfg.provider);
  if (p.engine !== "chat" && p.engine !== "responses") {
    throw new PdError("agent_not_configured", `${p.name} doesn't use pd's own agent loop.`);
  }
  const problem = agentProblem(ctx, env);
  if (problem) throw new PdError("agent_not_configured", problem);
  return { provider: p, engine: p.engine, baseUrl: cfg.baseUrl!, model: cfg.model!, apiKey: agentKey(ctx, env) };
}

/**
 * Checks the setup with one small request that holds no personal details.
 * Claude is checked when the agent next runs; Ollama by listing its models.
 */
export async function testAgent(ctx: Context, fetchImpl: typeof fetch = fetch) {
  const problem = agentProblem(ctx);
  if (problem) return { ok: false, message: problem };
  const cfg = checkAgentConfig(getAgentConfig(ctx));
  const p = agentProvider(cfg.provider);
  if (p.engine === "external") return { ok: true, message: "Your own agent connects when you start it." };
  if (cfg.provider === "claude") return { ok: true, message: "Claude is checked when the agent next runs." };
  try {
    if (cfg.provider === "ollama") {
      const res = await fetchImpl(`${cfg.baseUrl}/api/tags`, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) return { ok: false, message: `Ollama answered ${res.status}.` };
      const names: string[] = (((await res.json()) as { models?: { name: string }[] }).models ?? []).map(
        (m: { name: string }) => m.name,
      );
      const has = names.some((n) => n === cfg.model || n === `${cfg.model}:latest`);
      return has
        ? { ok: true, message: `Ollama is reachable and has ${cfg.model}.` }
        : { ok: false, message: `Ollama is reachable but doesn't have ${cfg.model}. Run "ollama pull ${cfg.model}".` };
    }
    const s = loopSettings(ctx);
    const turn = await modelSession({
      ...s,
      system: "You are checking a connection.",
      prompt: "Reply with the single word: ready",
      tools: [],
      fetch: fetchImpl,
      sleep: async () => {},
    }).send(AbortSignal.timeout(60_000));
    // No quotes or backslashes from the model: the installer reads this message out of JSON with sed.
    const reply = turn.text
      .replace(/["\\\s]+/g, " ")
      .trim()
      .slice(0, 40);
    return { ok: true, message: `${p.name} answered with ${s.model}: ${reply || "(an empty reply)"}` };
  } catch (e) {
    return { ok: false, message: (e as Error).message };
  }
}
