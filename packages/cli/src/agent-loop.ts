import {
  addUsage,
  emptyUsage,
  type ModelSession,
  modelSession,
  portableSchema,
  type RunLog,
  type RunUsage,
  type ToolSpec,
} from "@broker-break/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

/**
 * pd's own agent loop, for models reached by API key (OpenAI, Gemini,
 * OpenRouter, any OpenAI-compatible server). It starts the same two MCP
 * servers Claude Code gets, offers the model only the allowed tools, and
 * refuses any other name it asks for. The model never gets a shell, files or
 * the web outside the browser: the loop is the only thing that acts, and it
 * only calls those tools.
 */

/** `timeout`: the most milliseconds one of its tools may take, as Claude Code's MCP settings have it. */
export type McpServer = { command: string; args: string[]; timeout: number };

export interface LoopOptions {
  servers: Record<string, McpServer>;
  /** Tool names each server may offer the model. */
  allowed: Record<string, readonly string[]>;
  system: string;
  prompt: string;
  model: Pick<Parameters<typeof modelSession>[0], "engine" | "baseUrl" | "apiKey" | "model">;
  /** Model turns before the run stops, whatever the model wants. */
  maxTurns: number;
  signal?: AbortSignal;
  /** Environment for the MCP servers. */
  env: Record<string, string>;
  /** Tokens are added here as each turn reports them, so the caller keeps them if the run fails. */
  usage?: RunUsage;
  /** The run's log: the model's words and each tool call and result, as they happen. */
  log?: Pick<RunLog, "message" | "call" | "result" | "tokens">;
  /** Called each time the model or a tool answered, so a run that has gone quiet can be told from a slow one. */
  onStep?: () => void;
  /** For tests: a ready model session instead of one over HTTP. */
  session?: (tools: ToolSpec[]) => ModelSession;
}

type CallResult = { content?: { type: string; text?: string }[]; isError?: boolean };

/** A tool's answer as text: images (screenshots) stay on disk and the model is told so. */
function resultText(r: CallResult): string {
  const text = (r.content ?? []).map((c) => (c.type === "text" ? (c.text ?? "") : `[${c.type} not shown]`)).join("\n");
  return r.isError ? `Error: ${text}` : text;
}

export async function runLoop(opts: LoopOptions) {
  const clients: Client[] = [];
  const route = new Map<string, { client: Client; timeout: number }>();
  const tools: ToolSpec[] = [];
  try {
    for (const [name, server] of Object.entries(opts.servers)) {
      const client = new Client({ name: "broker-break-agent", version: "0.1.0" });
      await client.connect(
        new StdioClientTransport({ command: server.command, args: server.args, env: opts.env, stderr: "ignore" }),
      );
      clients.push(client);
      const allowed = new Set(opts.allowed[name] ?? []);
      for (const t of (await client.listTools()).tools) {
        if (!allowed.has(t.name) || route.has(t.name)) continue;
        route.set(t.name, { client, timeout: server.timeout });
        tools.push({ name: t.name, description: t.description ?? "", parameters: portableSchema(t.inputSchema) });
      }
    }

    const session =
      opts.session?.(tools) ?? modelSession({ ...opts.model, system: opts.system, prompt: opts.prompt, tools });
    const usage = opts.usage ?? emptyUsage();
    let turns = 0;
    let text = "";
    let toolCalls = 0;
    while (turns < opts.maxTurns) {
      if (opts.signal?.aborted) return { result: text, turns, toolCalls, usage, stopped: "timeout" as const };
      const turn = await session.send(opts.signal);
      opts.onStep?.();
      turns++;
      addUsage(usage, turn.usage);
      opts.log?.tokens(usage);
      if (turn.text) opts.log?.message(turn.text);
      text = turn.text || text;
      if (!turn.calls.length) return { result: text, turns, toolCalls, usage };
      const results: { id: string; output: string }[] = [];
      for (const call of turn.calls) {
        toolCalls++;
        const tool = route.get(call.name);
        let parsed: unknown = call.arguments;
        try {
          parsed = JSON.parse(call.arguments || "{}");
        } catch {}
        opts.log?.call(call.id, call.name, parsed);
        const args =
          parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : undefined;
        let output: string;
        if (!tool) {
          output = `Error: there is no tool called ${call.name}. Use only the tools you were given.`;
        } else {
          output = args
            ? await tool.client
                .callTool({ name: call.name, arguments: args }, undefined, {
                  signal: opts.signal,
                  timeout: tool.timeout,
                })
                .then((r) => resultText(r as CallResult))
                .catch((e: Error) => `Error: ${e.message}`)
            : "Error: the arguments weren't a JSON object.";
        }
        opts.log?.result(call.id, output, output.startsWith("Error:"));
        opts.onStep?.();
        results.push({ id: call.id, output });
      }
      session.addResults(results);
    }
    return { result: text, turns, toolCalls, usage, stopped: "max_turns" as const };
  } finally {
    await Promise.all(clients.map((c) => c.close().catch(() => {})));
  }
}
