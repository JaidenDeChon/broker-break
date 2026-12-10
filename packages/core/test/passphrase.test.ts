import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { writeBackup } from "../src/backup";
import { initialize, openContext } from "../src/context";
import { helperCheckIn, helperPlan, helperStatus, settleKeyJob } from "../src/helper";
import { setVaultPassphrase } from "../src/host-settings";
import { addPerson } from "../src/people";
import {
  forgetUnlocked,
  generateKey,
  isLockedKeyText,
  keyFileText,
  lockKey,
  readKey,
  sodiumReady,
  toRecoveryCode,
  unlockKey,
  unlockVault,
  unlockWithRecoveryCode,
} from "../src/vault";
import { tempPaths } from "./helpers";

const PASS = "correct horse battery staple";
let paths: ReturnType<typeof tempPaths>;
afterEach(() => paths?.cleanup());

/** An install with one person, then its key file swapped for the locked form. */
async function lockedInstall() {
  paths = tempPaths();
  await initialize(paths, { actor: "test" });
  const ctx = await openContext(paths, "test");
  addPerson(ctx, { displayName: "Jane", jurisdiction: "AZ", consent: true });
  const key = readKey(paths);
  writeFileSync(paths.keyFile, lockKey(key, PASS));
  return key;
}

describe("passphrase mode", () => {
  test("a locked key opens only with its passphrase", async () => {
    await sodiumReady;
    const key = generateKey();
    const text = lockKey(key, PASS);
    expect(isLockedKeyText(text)).toBe(true);
    expect(text).not.toContain(keyFileText(key).trim());
    expect(unlockKey(text, PASS)).toEqual(key);
    expect(() => unlockKey(text, `${PASS}!`)).toThrow("doesn't unlock");
    expect(() => lockKey(key, "short")).toThrow("at least 12");
  });

  test("a tampered file can't ask for huge memory or skip the work", async () => {
    await sodiumReady;
    const text = lockKey(generateKey(), PASS);
    const body = JSON.parse(Buffer.from(text.trim().slice(text.indexOf(":") + 1), "base64").toString());
    for (const bad of [{ memory: 8_000_000 }, { passes: 0 }, { memory: 1 }]) {
      const forged = `pd-locked-key.v1:${Buffer.from(JSON.stringify({ ...body, ...bad })).toString("base64")}`;
      expect(() => unlockKey(forged, PASS)).toThrow("damaged");
    }
  });

  test("nothing opens until someone unlocks; forget locks it again", async () => {
    await lockedInstall();
    await expect(openContext(paths, "test")).rejects.toThrow("pd vault unlock");
    expect(() => unlockVault(paths, "wrong passphrase here")).toThrow("doesn't unlock");
    expect(existsSync(paths.unlockedKeyFile!)).toBe(false);

    expect(unlockVault(paths, PASS).unlocked).toBe(true);
    const ctx = await openContext(paths, "test");
    expect(ctx.vault.id).toBeString();
    await initialize(paths, { actor: "test" }); // re-running init (the installer does) works unlocked
    expect(forgetUnlocked(paths)).toEqual({ locked: true });
    await expect(openContext(paths, "test")).rejects.toThrow("locked");
  });

  test("an unlocked copy of a different key is ignored", async () => {
    await lockedInstall();
    unlockVault(paths, PASS);
    writeFileSync(paths.unlockedKeyFile!, keyFileText(generateKey()));
    await expect(openContext(paths, "test")).rejects.toThrow("locked");
  });

  test("backups work while unlocked; a plain key file still works as before", async () => {
    const key = await lockedInstall();
    unlockVault(paths, PASS);
    const out = `${paths.dataDir}/b.bbbackup`;
    writeBackup(await openContext(paths, "test"), out);
    expect(readFileSync(out).length).toBeGreaterThan(0);
    writeFileSync(paths.keyFile, keyFileText(key));
    expect(() => unlockVault(paths, PASS)).toThrow("nothing to unlock");
    expect((await openContext(paths, "test")).vault.id).toBeString();
  });
});

describe("the unlocked copy", () => {
  test("never lands in a folder others can open, or through a link", async () => {
    await lockedInstall();
    const { mkdirSync, symlinkSync, chmodSync } = await import("node:fs");
    const { dirname, join } = await import("node:path");
    const dir = dirname(paths.unlockedKeyFile!);
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o755);
    expect(() => unlockVault(paths, PASS)).toThrow("only this user");
    chmodSync(dir, 0o700);
    const target = join(paths.dataDir, "elsewhere");
    writeFileSync(target, "");
    symlinkSync(target, paths.unlockedKeyFile!);
    unlockVault(paths, PASS);
    expect(readFileSync(target, "utf8")).toBe(""); // the link was replaced, not written through
    expect((await openContext(paths, "test")).vault.id).toBeString();
  });
});

describe("passphrase from the dashboard", () => {
  test("a forgotten passphrase: the recovery code unlocks instead", async () => {
    const key = await lockedInstall();
    expect(() => unlockWithRecoveryCode(paths, toRecoveryCode(generateKey()))).toThrow("different install");
    unlockWithRecoveryCode(paths, toRecoveryCode(key).toLowerCase());
    expect(readKey(paths)).toEqual(key);
  });

  test("the helper gets the new key file: locked with the passphrase, or plain again", async () => {
    paths = tempPaths();
    await initialize(paths, { actor: "test" });
    const ctx = await openContext(paths, "dashboard");
    const key = readKey(paths);
    const t0 = new Date("2026-12-10T10:00:00Z");
    helperCheckIn(ctx, { os: "mac", version: "2" }, t0);
    expect(() => setVaultPassphrase(ctx, PASS, t0)).toThrow("older version");
    helperCheckIn(ctx, { os: "mac", version: "3" }, t0);
    expect(() => setVaultPassphrase(ctx, null, t0)).toThrow("no passphrase");
    expect(() => setVaultPassphrase(ctx, "short", t0)).toThrow("at least 12");
    const job = setVaultPassphrase(ctx, PASS, t0);
    helperCheckIn(ctx, { os: "mac", version: "3" }, t0);
    const line = helperPlan(ctx, job.id, t0).trim();
    expect(line.startsWith("key pd-locked-key.v1:")).toBe(true);
    expect(unlockKey(line.slice(4), PASS)).toEqual(key);
    const agent = await openContext(paths, "claude-code");
    expect(() => setVaultPassphrase(agent, null, t0)).toThrow("Only a person");
  });
});

test("a key job whose file is in place is done once the app opens again", async () => {
  paths = tempPaths();
  await initialize(paths, { actor: "test" });
  const ctx = await openContext(paths, "dashboard");
  const t0 = new Date();
  helperCheckIn(ctx, { os: "mac", version: "3" }, t0);
  const job = setVaultPassphrase(ctx, PASS, t0);
  helperCheckIn(ctx, { os: "mac", version: "3" }, t0);
  settleKeyJob(ctx, t0);
  expect(helperStatus(ctx, t0).job?.state).toBe("running");
  writeFileSync(paths.keyFile, `${helperPlan(ctx, job.id, t0).slice(4)}`);
  settleKeyJob(ctx, t0);
  expect(helperStatus(ctx, t0).job).toMatchObject({ id: job.id, state: "done" });
});
