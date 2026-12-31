import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addPerson, type Context, initialize, listRuns, openContext, runSteps, stopRun } from "@broker-break/core";
import { runAgent } from "../src/agent";
import { runLoop } from "../src/agent-loop";
import { followProcess, watchRun } from "../src/run-watch";

let root: string;
let ctx: Context;
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "pd-run-watch-"));
  const paths = {
    dataDir: join(root, "data"),
    keyFile: join(root, "secrets", "vault.key"),
    unlockedKeyFile: join(root, "run", "vault.key"),
  };
  await initialize(paths, { actor: "test" });
  ctx = await openContext(paths, "scheduler");
  addPerson(ctx, {
    displayName: "Jane",
    jurisdiction: "AZ",
    consent: true,
    identifiers: [
      { kind: "name", value: "Jane Doe" },
      { kind: "city", value: "Tempe, AZ" },
    ],
  });
  process.env.CLAUDE_CODE_OAUTH_TOKEN = "sk-ant-oat01-test";
});
afterEach(() => {
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  rmSync(root, { recursive: true, force: true });
});

/** A stand-in for claude. */
const claude = (body: string) => {
  const path = join(root, "claude");
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
};
const SAYS = `echo '${JSON.stringify({ type: "assistant", message: { id: "m1", content: [{ type: "text", text: "Hi" }] } })}'`;
/** A second, in minutes. */
const SECOND = 1 / 60;

test("a run in which nothing happens is ended as stuck, and the Runs page says so", async () => {
  const r = await runAgent(ctx, {
    maxJobs: 1,
    prepared: true,
    claude: claude(`${SAYS}\nexec sleep 30`),
    stuckMinutes: SECOND,
  });
  expect(r).toMatchObject({ ran: true, stuck: true });
  const [run] = listRuns(ctx);
  expect(run).toMatchObject({ outcome: "stuck", status: "attention" });
  expect(runSteps(ctx, run!.id).steps.at(-1)?.summary).toContain("Nothing happened for");
});

test("a slow run that keeps saying something isn't stuck", async () => {
  const r = await runAgent(ctx, {
    maxJobs: 1,
    prepared: true,
    claude: claude(`for i in 1 2 3 4 5 6; do ${SAYS}; sleep 0.5; done`),
    stuckMinutes: 2 * SECOND,
  });
  expect(r).toMatchObject({ ran: true, exitCode: 0 });
  expect(r).not.toHaveProperty("stuck");
});

test("a person can stop a run while it waits", async () => {
  const going = runAgent(ctx, { maxJobs: 1, prepared: true, claude: claude("exec sleep 30") });
  const person = { ...ctx, actor: "dashboard" };
  for (let run = listRuns(ctx)[0]; ; run = listRuns(ctx)[0]) {
    if (run) {
      stopRun(person, run.id);
      break;
    }
    await Bun.sleep(20);
  }
  expect(await going).toMatchObject({ stopped: true });
});

const GRACE_MS = 200;
const follow = (script: string, signal: AbortSignal) => {
  const heard: string[] = [];
  const proc = Bun.spawn(["sh", "-c", script], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const on = { stdout: (t: string) => heard.push(t), stderr: () => {} };
  return { heard, code: followProcess(proc, signal, on, GRACE_MS) };
};

test("a process that ignores being asked to stop is killed, and output its child holds open isn't waited for", async () => {
  const started = Date.now();
  const { heard, code } = follow(
    "trap '' TERM; echo up; sleep 30 & while :; do sleep 0.1; done",
    AbortSignal.timeout(300),
  );
  expect(await code).not.toBe(0);
  expect(heard.join("")).toBe("up\n");
  expect(Date.now() - started).toBeLessThan(10_000);
}, 15_000);

test("a process that ends by itself keeps all it said", async () => {
  const { heard, code } = follow("echo one; echo two; exit 3", new AbortController().signal);
  expect(await code).toBe(3);
  expect(heard.join("")).toBe("one\ntwo\n");
});

test("the first reason to end a run stands, and one that's over isn't ended", async () => {
  const w = watchRun({ limitMs: 20, stuckMs: 10_000 });
  w.end("browser_closed");
  await Bun.sleep(40);
  expect(w.reason()).toBe("browser_closed");
  const over = watchRun({ limitMs: 20, stuckMs: 20 });
  over.done();
  await Bun.sleep(40);
  expect(over.reason()).toBeNull();
});

test("in pd's own loop, a browser step that never answers fails, and the agent goes on", async () => {
  // An MCP server whose only tool never answers, as a page that stopped working.
  const server = join(root, "stuck.ts");
  writeFileSync(
    server,
    `import { McpServer } from "${require.resolve("@modelcontextprotocol/sdk/server/mcp.js")}";
import { StdioServerTransport } from "${require.resolve("@modelcontextprotocol/sdk/server/stdio.js")}";
const s = new McpServer({ name: "stuck", version: "0" });
s.registerTool("browser_snapshot", { description: "x", inputSchema: {} }, () => new Promise(() => {}));
await s.connect(new StdioServerTransport());`,
  );
  const outputs: string[] = [];
  let steps = 0;
  let turn = 0;
  const out = await runLoop({
    servers: { playwright: { command: "bun", args: [server], timeout: 300 } },
    allowed: { playwright: ["browser_snapshot"] },
    system: "",
    prompt: "",
    model: { engine: "chat", baseUrl: "https://unused.example", apiKey: "", model: "m" },
    maxTurns: 3,
    env: process.env as Record<string, string>,
    onStep: () => {
      steps++;
    },
    session: () => ({
      async send() {
        const calls = ++turn === 1 ? [{ id: "1", name: "browser_snapshot", arguments: "{}" }] : [];
        return { text: "Moved on.", calls, usage: { input: 1, output: 1, cached: 0 } };
      },
      addResults: (r) => outputs.push(...r.map((x) => x.output)),
    }),
  });
  expect(out.result).toBe("Moved on.");
  expect(outputs[0]).toStartWith("Error:");
  expect(steps).toBe(3);
}, 15_000);
