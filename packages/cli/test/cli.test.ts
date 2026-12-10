import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "pd-cli-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

// Every test here starts `pd` in a fresh Bun process, several times; on a busy machine
// that outruns bun's 5 s default.
setDefaultTimeout(30_000);

const CLI = join(import.meta.dir, "..", "src", "index.ts");
const env = { ...process.env, PD_DATA_DIR: join(root, "data"), PD_VAULT_KEY_FILE: join(root, "secrets", "vault.key") };

function pd(...args: string[]) {
  const p = Bun.spawnSync(["bun", CLI, ...args], { env });
  return { code: p.exitCode, json: JSON.parse(p.stdout.toString()) };
}

describe("pd", () => {
  test("keygen --stdout prints a key, and --recover rebuilds the same key from its code on stdin", () => {
    const made = pd("keygen", "--stdout");
    expect(made.code).toBe(0);
    expect(made.json.key).toBeString();
    const p = Bun.spawnSync(["bun", CLI, "keygen", "--stdout", "--recover"], {
      env,
      stdin: new TextEncoder().encode(`${made.json.recoveryCode}\n`),
    });
    const recovered = JSON.parse(p.stdout.toString());
    expect(recovered.key).toBe(made.json.key);
    expect(recovered).not.toHaveProperty("recoveryCode");
    expect(pd("keygen").json.error.code).toBe("invalid_args");
  });

  test("phase 1 gate: one person stored, encrypted, via the CLI", () => {
    expect(pd("status").json.error.code).toBe("not_initialized");

    const init = pd("init");
    expect(init.code).toBe(0);
    expect(init.json.recoveryCode).toBeString();

    const added = pd(
      "person",
      "add",
      "--name",
      "Jane",
      "--state",
      "AZ",
      "--consent",
      "--email",
      "jane@example.com",
      "--past-address",
      "1 Old Rd",
    );
    expect(added.code).toBe(0);
    expect(added.json.identifierCounts).toEqual({ email: 1, address: 1 });

    const shown = pd("person", "show", added.json.id, "--reveal");
    expect(shown.json.identifiers.map((i: { value: string }) => i.value)).toEqual(["jane@example.com", "1 Old Rd"]);

    expect(pd("status").json.people).toEqual({ active: 1, inactive: 0 });
  });

  test("opt-out preferences: alias, redacted ID, auto-send setting", () => {
    const id = pd("person", "list").json[0].id;
    const edited = pd("person", "edit", id, "--optout-email", "jane.optout@example.com");
    expect(edited.json.hasOptOutEmail).toBe(true);
    const idFile = join(root, "id.png");
    writeFileSync(idFile, "fake");
    expect(pd("person", "id", "set", id, "--file", idFile).json.hasIdDocument).toBe(true);
    expect(pd("person", "show", id).json.hasIdDocument).toBe(true);
    const set = pd("settings", "set", "optout.send_id_without_asking", "true");
    expect(set.json).toMatchObject({ value: true, scope: "household" });
    expect(set.json.tokenUsage).toBeUndefined();
    expect(pd("person", "id", "remove", id).json.hasIdDocument).toBe(false);
    expect(pd("report", "opt_nope", "--result", "submitted").json.error.code).toBe("unknown_job");
    const pw = join(root, "pw.txt");
    writeFileSync(pw, "app-password\n");
    const mb = pd(
      "person",
      "mailbox",
      "set",
      id,
      "--host",
      "imap.example.com",
      "--user",
      "jane",
      "--password-file",
      pw,
    );
    expect(mb.json).toEqual({ personId: id, hasMailbox: true });
    expect(JSON.stringify(pd("person", "show", id, "--reveal").json)).not.toContain("app-password");
    expect(pd("discord", "setup", "--channel", "123456789", "--user", "555555555").json.allowedUserIds).toEqual([
      "555555555",
    ]);
    expect(
      pd("--actor", "claude-code", "settings", "set", "optout.send_id_without_asking", "true").json.error.code,
    ).toBe("person_only");
  });

  test("errors are JSON with a code and exit 1", () => {
    const r = pd("person", "add", "--name", "X", "--state", "Narnia");
    expect(r.code).toBe(1);
    expect(r.json.error.code).toBe("unknown_jurisdiction");
  });

  test("validates the repo's broker catalog", () => {
    const r = pd("brokers", "validate");
    expect(r.code).toBe(0);
    expect(r.json.ok).toBe(true);
  });

  test("a run on the host: only once a person turns it on, and both tools start in the container", () => {
    pd("person", "add", "--name", "Jo", "--legal-name", "Jo Doe", "--city", "Tempe, AZ", "--state", "AZ", "--consent");
    expect(pd("agent", "host-plan").json.error.code).toBe("agent_in_container");
    expect(pd("--actor", "claude-code", "settings", "set", "agent.on_host", "true").json.error.code).toBe(
      "person_only",
    );
    expect(pd("settings", "set", "agent.on_host", "true").code).toBe(0);
    const r = pd("agent", "run").json;
    expect(r.ran).toBe(false);
    expect(r.reason).toContain("on your computer");

    const plan = pd("agent", "host-plan", "--max-jobs", "3").json;
    expect(plan.due).toBeGreaterThan(0);
    expect(pd("agent", "host-plan").json.error.code).toBe("agent_busy"); // one run at a time
    const part = (name: string, work = plan.work) =>
      Bun.spawnSync(["bun", CLI, "agent", "host-part", work, name], { env }).stdout.toString();
    const mcp = JSON.parse(part("mcp"));
    for (const server of Object.values(mcp.mcpServers) as { command: string; args: string[] }[]) {
      expect(server.command).toBe("docker");
      expect(server.args.slice(0, 4)).toEqual(["compose", "exec", "-T", "app"]);
    }
    expect(mcp.mcpServers["broker-break"].args).toContain("claude-code");
    expect(part("system")).toContain("Broker Break agent");
    const args = part("args").split("\n");
    expect(args[1]).toContain("Stop after 3 jobs");
    for (const flag of [
      "--restricted",
      "--no-session-persistence",
      "--strict-mcp-config",
      "{system_file}",
      "{mcp_file}",
    ]) {
      expect(args).toContain(flag);
    }
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("dontAsk");
    expect(args[args.indexOf("--disallowedTools") + 1]).toContain("PowerShell");
    expect(part("nope")).toContain("invalid_args");
    expect(part("mcp", root)).toContain("invalid_args"); // only folders host-plan made
    expect(pd("agent", "host-done", plan.work).json).toEqual({ removed: true });
    expect(pd("agent", "host-done", plan.work).json.error.code).toBe("invalid_args");
  });
});
