import { describe, expect, test } from "bun:test";
import { agentModel } from "../src/agent";

describe("agent model", () => {
  test("Ollama: a local model through Ollama's Anthropic API, with no Claude credential", () => {
    const m = agentModel({ PD_OLLAMA_URL: "http://host.docker.internal:11434", PD_AGENT_MODEL: "qwen3.5" });
    expect(m).toEqual({
      env: {
        ANTHROPIC_BASE_URL: "http://host.docker.internal:11434",
        ANTHROPIC_AUTH_TOKEN: "ollama",
        ANTHROPIC_API_KEY: "",
      },
      args: ["--model", "qwen3.5"],
    });
  });

  test("Ollama needs a model and a real URL", () => {
    expect(() => agentModel({ PD_OLLAMA_URL: "http://localhost:11434" })).toThrow("PD_AGENT_MODEL");
    expect(() => agentModel({ PD_OLLAMA_URL: "localhost:11434", PD_AGENT_MODEL: "x" })).toThrow("should look like");
  });

  test("Claude: the token, and a model only when one is named", () => {
    const prev = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "test-token";
    try {
      expect(agentModel({})).toEqual({ env: { CLAUDE_CODE_OAUTH_TOKEN: "test-token" }, args: [] });
      expect(agentModel({ PD_AGENT_MODEL: "claude-sonnet-5-5" }).args).toEqual(["--model", "claude-sonnet-5-5"]);
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
      else process.env.CLAUDE_CODE_OAUTH_TOKEN = prev;
    }
  });
});
