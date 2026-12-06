import { describe, expect, test } from "bun:test";
import { agentModel } from "../src/agent";

describe("agent model", () => {
  test("Ollama: a local model through Ollama's Anthropic API, with no Claude credential", () => {
    const m = agentModel({ PD_OLLAMA_URL: "http://host.docker.internal:11434", PD_AGENT_MODEL: "qwen3.5" });
    expect(m.args).toEqual(["--model", "qwen3.5"]);
    expect(m.env).toMatchObject({
      ANTHROPIC_BASE_URL: "http://host.docker.internal:11434",
      ANTHROPIC_AUTH_TOKEN: "ollama",
      ANTHROPIC_API_KEY: "",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "qwen3.5",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    });
    expect(m.env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
  });

  test("Ollama needs a model, a real URL, and to stay on this computer", () => {
    const local = "http://localhost:11434";
    expect(() => agentModel({ PD_OLLAMA_URL: local })).toThrow("PD_AGENT_MODEL");
    expect(() => agentModel({ PD_OLLAMA_URL: "localhost:11434", PD_AGENT_MODEL: "x" })).toThrow("should look like");
    expect(() => agentModel({ PD_OLLAMA_URL: local, PD_AGENT_MODEL: "gpt-oss:120b-cloud" })).toThrow("cloud model");
    expect(() => agentModel({ PD_OLLAMA_URL: local, PD_AGENT_MODEL: "kimi-k2:cloud" })).toThrow("cloud model");
    expect(() => agentModel({ PD_OLLAMA_URL: "https://ollama.com", PD_AGENT_MODEL: "qwen3.5" })).toThrow("cloud model");
  });

  test("Claude: the token, and a model only when one is named", () => {
    const env = { CLAUDE_CODE_OAUTH_TOKEN: "test-token" };
    expect(agentModel(env)).toEqual({ env, args: [] });
    expect(agentModel({ ...env, PD_AGENT_MODEL: "claude-sonnet-5-5" }).args).toEqual(["--model", "claude-sonnet-5-5"]);
  });
});
