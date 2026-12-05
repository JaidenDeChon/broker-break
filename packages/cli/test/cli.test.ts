import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "pd-cli-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const CLI = join(import.meta.dir, "..", "src", "index.ts");
const env = { ...process.env, PD_DATA_DIR: join(root, "data"), PD_VAULT_KEY_FILE: join(root, "secrets", "vault.key") };

function pd(...args: string[]) {
  const p = Bun.spawnSync(["bun", CLI, ...args], { env });
  return { code: p.exitCode, json: JSON.parse(p.stdout.toString()) };
}

describe("pd", () => {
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

  test("errors are JSON with a code and exit 1", () => {
    const r = pd("person", "add", "--name", "X", "--state", "TX");
    expect(r.code).toBe(1);
    expect(r.json.error.code).toBe("jurisdiction_disabled");
  });

  test("validates the repo's broker catalog", () => {
    const r = pd("brokers", "validate");
    expect(r.code).toBe(0);
    expect(r.json.ok).toBe(true);
  });
});
