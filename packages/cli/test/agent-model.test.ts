import { describe, expect, test } from "bun:test";
import { claudeCodeModel, hostModelLines } from "../src/agent";

describe("Claude Code's model", () => {
  test("Ollama: a local model through Ollama's Anthropic API, with no Claude credential", () => {
    const m = claudeCodeModel(
      { provider: "ollama", baseUrl: "http://host.docker.internal:11434", model: "qwen3.5" },
      "sk-ant-oat-test",
    );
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
    const o = (baseUrl: string, model?: string) => () => claudeCodeModel({ provider: "ollama", baseUrl, model }, "");
    expect(o(local)).toThrow("needs a model");
    expect(o("localhost:11434", "x")).toThrow("should look like");
    expect(o(local, "gpt-oss:120b-cloud")).toThrow("cloud model");
    expect(o(local, "kimi-k2:cloud")).toThrow("cloud model");
    expect(o("https://ollama.com", "qwen3.5")).toThrow("cloud model");
  });

  test("Claude: the token or API key, and a model only when one is named", () => {
    expect(claudeCodeModel({ provider: "claude" }, "sk-ant-oat01-x")).toEqual({
      env: { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-x" },
      args: [],
    });
    expect(claudeCodeModel({ provider: "claude", model: "claude-sonnet-5-5" }, "sk-ant-api03-x")).toEqual({
      env: { ANTHROPIC_API_KEY: "sk-ant-api03-x" },
      args: ["--model", "claude-sonnet-5-5"],
    });
    expect(() => claudeCodeModel({ provider: "claude" }, "")).toThrow("No Claude credential");
    expect(() => claudeCodeModel({ provider: "openai", model: "x" }, "k")).toThrow("Claude or Ollama only");
  });

  test("host lines: Ollama's variables from the host's own address", () => {
    const lines = hostModelLines({ PD_OLLAMA_URL: "http://localhost:11434", PD_AGENT_MODEL: "qwen3.5" });
    expect(lines).toContain("env=ANTHROPIC_BASE_URL=http://localhost:11434");
    expect(lines).toContain("arg=qwen3.5");
    expect(hostModelLines({})).toBe("");
  });

  test("host lines: with Ollama chosen in the app, a run without its address stops instead of using Claude", () => {
    const saved = { provider: "ollama" as const, baseUrl: "http://host.docker.internal:11434", model: "qwen3.5" };
    expect(() => hostModelLines({}, saved)).toThrow("PD_OLLAMA_URL");
    expect(hostModelLines({ PD_OLLAMA_URL: "http://localhost:11434" }, saved)).toContain("arg=qwen3.5");
  });
});
