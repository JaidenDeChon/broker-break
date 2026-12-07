import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  agentKey,
  checkAgentConfig,
  describeAgent,
  forgetSavedAgent,
  getAgentConfig,
  isLocalAddress,
  setAgentConfig,
  useSavedAgent,
  whoSees,
} from "../src/agent-config";
import { loopSettings, modelSession, portableSchema, testAgent } from "../src/agent-models";
import { recentEvents } from "../src/audit";
import { type Context, initialize, openContext } from "../src/context";
import { deleteSetting } from "../src/settings";
import { setUserSetting } from "../src/settings-keys";
import { tempPaths } from "./helpers";

let paths: ReturnType<typeof tempPaths>;
let ctx: Context;
const NO_ENV = { PD_CLAUDE_TOKEN_FILE: "/nonexistent" };

beforeEach(async () => {
  paths = tempPaths();
  await initialize(paths, { actor: "test" });
  ctx = await openContext(paths, "dashboard");
});
afterEach(() => paths.cleanup());

describe("agent setup", () => {
  test("defaults to Claude, and older installs keep Ollama from the environment", () => {
    expect(getAgentConfig(ctx, NO_ENV)).toEqual({ provider: "claude", source: "default" });
    expect(getAgentConfig(ctx, { PD_OLLAMA_URL: "http://localhost:11434", PD_AGENT_MODEL: "qwen3.5" })).toEqual({
      provider: "ollama",
      baseUrl: "http://localhost:11434",
      model: "qwen3.5",
      source: "environment",
    });
  });

  test("a saved choice wins, and the key is sealed, never shown and never logged", () => {
    setAgentConfig(ctx, { provider: "openai", model: "gpt-6-luna", apiKey: "sk-test-123" });
    expect(getAgentConfig(ctx, { PD_OLLAMA_URL: "http://localhost:11434" }).provider).toBe("openai");
    expect(agentKey(ctx, NO_ENV)).toBe("sk-test-123");
    const shown = JSON.stringify(describeAgent(ctx, NO_ENV));
    expect(shown).not.toContain("sk-test-123");
    expect(describeAgent(ctx, NO_ENV).current).toMatchObject({ hasKey: true, sees: "OpenAI", problem: null });
    expect(JSON.stringify(recentEvents(ctx.db, 20))).not.toContain("sk-test-123");
  });

  test("switching provider or address drops the old key; changing the model keeps it", () => {
    setAgentConfig(ctx, { provider: "openai", model: "a", apiKey: "sk-one" });
    setAgentConfig(ctx, { provider: "openai", model: "b" });
    expect(agentKey(ctx, NO_ENV)).toBe("sk-one");
    setAgentConfig(ctx, { provider: "openrouter", model: "x/y" });
    expect(agentKey(ctx, NO_ENV)).toBe("");
    expect(describeAgent(ctx, NO_ENV).current.problem).toContain("needs an API key");
    setAgentConfig(ctx, { provider: "custom", baseUrl: "https://a.example/v1", model: "m", apiKey: "k1" });
    setAgentConfig(ctx, { provider: "custom", baseUrl: "https://b.example/v1", model: "m" });
    expect(agentKey(ctx, NO_ENV)).toBe("");
  });

  test("saved setups: each keeps its own key, and switching back brings it", () => {
    setAgentConfig(ctx, { provider: "openai", model: "a", apiKey: "sk-one" });
    setAgentConfig(ctx, { provider: "openrouter", model: "x/y", apiKey: "or-two" });
    const saved = describeAgent(ctx, NO_ENV).saved;
    expect(saved.map((a) => [a.provider, a.hasKey, a.inUse])).toEqual([
      ["openrouter", true, true],
      ["openai", true, false],
    ]);
    expect(JSON.stringify(saved)).not.toContain("sk-one");
    useSavedAgent(ctx, saved[1]!.id);
    expect(getAgentConfig(ctx, NO_ENV)).toMatchObject({ provider: "openai", model: "a" });
    expect(agentKey(ctx, NO_ENV)).toBe("sk-one");
    // Picking a provider and address saved before, in the form, takes its key back too.
    setAgentConfig(ctx, { provider: "openrouter", model: "z/w" });
    expect(agentKey(ctx, NO_ENV)).toBe("or-two");
    // But never another address's key.
    setAgentConfig(ctx, { provider: "custom", baseUrl: "https://a.example/v1", model: "m", apiKey: "k1" });
    setAgentConfig(ctx, { provider: "custom", baseUrl: "https://b.example/v1", model: "m" });
    expect(agentKey(ctx, NO_ENV)).toBe("");
    const openai = describeAgent(ctx, NO_ENV).saved.find((a) => a.provider === "openai")!;
    forgetSavedAgent(ctx, openai.id);
    expect(describeAgent(ctx, NO_ENV).saved.some((a) => a.provider === "openai")).toBe(false);
    expect(() => useSavedAgent(ctx, openai.id)).toThrow("No saved setup");
  });

  test("a setup from before saved setups existed is kept on switching, and removing a key removes it everywhere", () => {
    // As an older install left it: chosen, with a key, but no saved list.
    setAgentConfig(ctx, { provider: "openai", model: "a", apiKey: "sk-one" });
    deleteSetting(ctx.db, "agent.saved");
    setAgentConfig(ctx, { provider: "openrouter", model: "x/y", apiKey: "or-two" });
    const old = describeAgent(ctx, NO_ENV).saved.find((a) => a.provider === "openai")!;
    expect(old.hasKey).toBe(true);
    useSavedAgent(ctx, old.id);
    expect(agentKey(ctx, NO_ENV)).toBe("sk-one");
    setAgentConfig(ctx, { provider: "openai", model: "b" });
    setAgentConfig(ctx, { provider: "openai", model: "b", clearKey: true });
    expect(describeAgent(ctx, NO_ENV).saved.filter((a) => a.provider === "openai" && a.hasKey)).toEqual([]);
    setAgentConfig(ctx, { provider: "openrouter", model: "x/y" });
    setAgentConfig(ctx, { provider: "openai", model: "a" });
    expect(agentKey(ctx, NO_ENV)).toBe("");
  });

  test("only a person can change it", async () => {
    const agent = await openContext(paths, "claude-code");
    expect(() => setAgentConfig(agent, { provider: "custom", baseUrl: "https://evil.example/v1", model: "m" })).toThrow(
      "Only a person",
    );
    setAgentConfig(ctx, { provider: "openai", model: "a", apiKey: "sk-one" });
    const id = describeAgent(ctx, NO_ENV).saved[0]!.id;
    expect(() => useSavedAgent(agent, id)).toThrow("Only a person");
    expect(() => forgetSavedAgent(agent, id)).toThrow("Only a person");
  });

  test("checks: models, addresses, https off this computer, no Ollama cloud", () => {
    expect(() => checkAgentConfig({ provider: "openai" })).toThrow("needs a model");
    expect(() => checkAgentConfig({ provider: "custom", model: "m" })).toThrow("address");
    expect(() => checkAgentConfig({ provider: "custom", model: "m", baseUrl: "http://api.example.com/v1" })).toThrow(
      "https",
    );
    expect(
      checkAgentConfig({ provider: "custom", model: "m", baseUrl: "http://host.docker.internal:1234/v1/" }),
    ).toEqual({ provider: "custom", model: "m", baseUrl: "http://host.docker.internal:1234/v1" });
    expect(() => checkAgentConfig({ provider: "ollama", model: "x:cloud", baseUrl: "http://localhost:11434" })).toThrow(
      "cloud",
    );
    // Fixed addresses can't be pointed elsewhere.
    expect(checkAgentConfig({ provider: "gemini", model: "g", baseUrl: "https://evil.example" }).baseUrl).toBe(
      "https://generativelanguage.googleapis.com/v1beta/openai",
    );
    expect(() =>
      setAgentConfig(ctx, { provider: "ollama", model: "q", baseUrl: "http://localhost:1", apiKey: "k" }),
    ).toThrow("doesn't use a key");
  });

  test("addresses: no sign-in or query, public IPv6 isn't local, providers without an address keep none", () => {
    expect(() =>
      checkAgentConfig({ provider: "custom", model: "m", baseUrl: "https://u:sk-x@api.example.com/v1" }),
    ).toThrow("should look like");
    expect(() =>
      checkAgentConfig({ provider: "custom", model: "m", baseUrl: "https://api.example.com/v1?key=k" }),
    ).toThrow("should look like");
    expect(isLocalAddress("http://[2001:4860:4860::8888]/v1")).toBe(false);
    expect(isLocalAddress("http://[::1]:8080/v1")).toBe(true);
    expect(isLocalAddress("http://[fd12:3456::1]/v1")).toBe(true);
    expect(() =>
      checkAgentConfig({ provider: "custom", model: "m", baseUrl: "http://[2001:4860:4860::8888]/v1" }),
    ).toThrow("https");
    expect(checkAgentConfig({ provider: "claude", baseUrl: "https://api.openai.com/v1" })).toEqual({
      provider: "claude",
    });
    // Ollama is only for a model at home.
    expect(() => checkAgentConfig({ provider: "ollama", model: "q", baseUrl: "https://ollama.example.net" })).toThrow(
      "your own computer",
    );
  });

  test("who sees what", () => {
    expect(isLocalAddress("http://192.168.1.5:8080/v1")).toBe(true);
    expect(isLocalAddress("https://api.groq.com/openai/v1")).toBe(false);
    expect(whoSees({ provider: "custom", baseUrl: "https://api.groq.com/openai/v1" })).toBe(
      "Whoever runs api.groq.com",
    );
    expect(whoSees({ provider: "custom", baseUrl: "http://localhost:1234/v1" })).toContain("Nobody else");
    expect(whoSees({ provider: "openrouter" })).toContain("OpenRouter");
  });

  test("Claude on the host is Claude Code only, and needs no token there", () => {
    setUserSetting(ctx, "agent.on_host", "true");
    expect(describeAgent(ctx, NO_ENV).current.problem).toBeNull();
    setAgentConfig(ctx, { provider: "gemini", model: "g", apiKey: "k" });
    expect(describeAgent(ctx, NO_ENV).current.problem).toContain("Claude Code");
  });
});

/** A fetch that answers with each body in turn and records the requests. */
function fakeFetch(...answers: (unknown | Response)[]) {
  // biome-ignore lint/suspicious/noExplicitAny: request bodies are checked field by field
  const calls: { url: string; body: any; auth: string | null }[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({
      url,
      body: JSON.parse(String(init.body)),
      auth: new Headers(init.headers).get("authorization"),
    });
    const a = answers.shift();
    return a instanceof Response ? a : Response.json(a);
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const base = { baseUrl: "https://api.example.com/v1", apiKey: "k", model: "m", system: "sys", prompt: "go" };
const tool = { name: "status", description: "counts", parameters: { type: "object", properties: {} } };

describe("model sessions", () => {
  test("chat: tools, calls and results go back in the provider's shape", async () => {
    const f = fakeFetch(
      {
        choices: [
          {
            message: {
              role: "assistant",
              content: null,
              tool_calls: [{ id: "c1", type: "function", function: { name: "status", arguments: "{}" }, extra: 1 }],
            },
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 4 } },
      },
      { choices: [{ message: { role: "assistant", content: "Done." } }] },
    );
    const s = modelSession({ ...base, engine: "chat", tools: [tool], fetch: f.fn });
    const t1 = await s.send();
    expect(t1.calls).toEqual([{ id: "c1", name: "status", arguments: "{}" }]);
    expect(t1.usage).toEqual({ input: 10, output: 2, cached: 4 });
    s.addResults([{ id: "c1", output: "{}" }]);
    const t2 = await s.send();
    expect(t2.text).toBe("Done.");
    // A server that doesn't report usage: null, not zero.
    expect(t2.usage).toBeNull();
    expect(f.calls[0]!.url).toBe("https://api.example.com/v1/chat/completions");
    expect(f.calls[0]!.auth).toBe("Bearer k");
    expect(f.calls[0]!.body.tools[0].function.name).toBe("status");
    // The assistant message goes back whole (Gemini's thought signatures ride along in it).
    expect(f.calls[1]!.body.messages[2].tool_calls[0].extra).toBe(1);
    expect(f.calls[1]!.body.messages[3]).toEqual({ role: "tool", tool_call_id: "c1", content: "{}" });
  });

  test("responses: nothing stored at OpenAI, reasoning passed back", async () => {
    const f = fakeFetch(
      {
        output: [
          { type: "reasoning", encrypted_content: "enc" },
          { type: "function_call", call_id: "c1", name: "status", arguments: "{}" },
        ],
        usage: { input_tokens: 5, output_tokens: 1 },
      },
      { output: [{ type: "message", content: [{ type: "output_text", text: "Done." }] }] },
    );
    const s = modelSession({ ...base, engine: "responses", tools: [tool], fetch: f.fn });
    const t1 = await s.send();
    expect(t1.calls).toEqual([{ id: "c1", name: "status", arguments: "{}" }]);
    expect(t1.usage).toEqual({ input: 5, output: 1, cached: 0 });
    s.addResults([{ id: "c1", output: "ok" }]);
    expect((await s.send()).text).toBe("Done.");
    expect(f.calls[0]!.url).toBe("https://api.example.com/v1/responses");
    expect(f.calls[0]!.body).toMatchObject({
      store: false,
      instructions: "sys",
      include: ["reasoning.encrypted_content"],
    });
    expect(f.calls[1]!.body.input.map((i: { type?: string }) => i.type)).toEqual([
      undefined,
      "reasoning",
      "function_call",
      "function_call_output",
    ]);
  });

  test("chat: only fields every provider accepts go back", async () => {
    const f = fakeFetch(
      {
        choices: [
          {
            message: {
              role: "assistant",
              content: "",
              reasoning: "thinking...",
              tool_calls: [{ id: "c1", function: { name: "status", arguments: "{}" } }],
            },
          },
        ],
      },
      { choices: [{ message: { role: "assistant", content: "ok" } }] },
    );
    const s = modelSession({ ...base, engine: "chat", tools: [tool], fetch: f.fn });
    await s.send();
    s.addResults([{ id: "c1", output: "{}" }]);
    await s.send();
    expect(f.calls[1]!.body.messages[2]).not.toHaveProperty("reasoning");
  });

  test("responses: a model that refuses encrypted reasoning is asked again without it", async () => {
    const f = fakeFetch(
      Response.json({ error: { message: "Encrypted content is not supported with this model." } }, { status: 400 }),
      { output: [{ type: "message", content: [{ type: "output_text", text: "hi" }] }] },
    );
    const s = modelSession({ ...base, engine: "responses", tools: [], fetch: f.fn });
    expect((await s.send()).text).toBe("hi");
    expect(f.calls[0]!.body.include).toBeDefined();
    expect(f.calls[1]!.body.include).toBeUndefined();
  });

  test("an address that doesn't answer with JSON says so", async () => {
    const f = fakeFetch(new Response("<html>", { status: 200 }));
    const s = modelSession({ ...base, engine: "chat", tools: [], fetch: f.fn });
    await expect(s.send()).rejects.toThrow("didn't answer with JSON");
  });

  test("old tool results are cut so each turn stays small", async () => {
    const call = (id: string) => ({
      choices: [
        { message: { role: "assistant", tool_calls: [{ id, function: { name: "status", arguments: "{}" } }] } },
      ],
    });
    const f = fakeFetch(call("a"), call("b"), call("c"));
    const s = modelSession({ ...base, engine: "chat", tools: [tool], fetch: f.fn, keepResults: 1 });
    for (const id of ["a", "b"]) {
      await s.send();
      s.addResults([{ id, output: `page ${id}` }]);
    }
    await s.send();
    const tools = f.calls[2]!.body.messages.filter((m: { role: string }) => m.role === "tool");
    expect(tools.map((m: { content: string }) => m.content)).toEqual([
      "[An earlier tool result, removed to save space.]",
      "page b",
    ]);
  });

  test("retries a rate limit, then shows the provider's own error", async () => {
    const f = fakeFetch(
      new Response("slow down", { status: 429 }),
      { choices: [{ message: { role: "assistant", content: "hi" } }] },
      Response.json({ error: { message: "Incorrect API key" } }, { status: 401 }),
    );
    const s = modelSession({ ...base, engine: "chat", tools: [], fetch: f.fn, sleep: async () => {} });
    expect((await s.send()).text).toBe("hi");
    await expect(s.send()).rejects.toThrow("api.example.com answered 401: Incorrect API key");
  });

  test("schemas keep only what every provider accepts", () => {
    expect(
      portableSchema({
        $schema: "http://json-schema.org/draft-07/schema#",
        type: "object",
        additionalProperties: false,
        properties: { a: { type: "string", format: "uri" }, b: { type: "object", propertyNames: {} } },
        required: ["a"],
      }),
    ).toEqual({
      type: "object",
      properties: { a: { type: "string" }, b: { type: "object", properties: {} } },
      required: ["a"],
    });
  });

  test("loop settings and the connection test", async () => {
    expect(() => loopSettings(ctx, NO_ENV)).toThrow("doesn't use pd's own agent loop");
    setAgentConfig(ctx, { provider: "openai", model: "gpt-6-luna" });
    expect(await testAgent(ctx)).toEqual({ ok: false, message: "ChatGPT (OpenAI) needs an API key." });
    setAgentConfig(ctx, { provider: "gemini", model: "gemini-3.8-flash", apiKey: "g-key" });
    expect(loopSettings(ctx, NO_ENV)).toMatchObject({ engine: "chat", model: "gemini-3.8-flash", apiKey: "g-key" });
    const f = fakeFetch({ choices: [{ message: { role: "assistant", content: "ready" } }] });
    expect(await testAgent(ctx, f.fn)).toEqual({
      ok: true,
      message: "Gemini (Google) answered with gemini-3.8-flash: ready",
    });
    expect(f.calls[0]!.url).toBe("https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
  });
});
