import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Where the app keeps its data and key. Inside Docker these come from the
 * Compose file; on a developer machine they default to folders in the repo
 * that git ignores.
 */
export interface Paths {
  /** Database, evidence files and settings. `/data` in the container. */
  dataDir: string;
  /** The vault key file. A Compose secret in the container. */
  keyFile: string;
  /**
   * Passphrase mode only: where "pd vault unlock" puts the unlocked key, in
   * memory (a tmpfs shared by the services in the container), until the
   * container stops. Unset means a locked key can't be used.
   */
  unlockedKeyFile?: string;
}

/** Memory-backed where the system has it, and one folder per user. */
const defaultUnlocked = () =>
  join(existsSync("/dev/shm") ? "/dev/shm" : tmpdir(), `broker-break-${process.getuid?.() ?? "user"}`, "vault.key");

export function resolvePaths(env: Record<string, string | undefined> = process.env): Paths {
  return {
    dataDir: resolve(env.PD_DATA_DIR ?? ".pd-data"),
    keyFile: resolve(env.PD_VAULT_KEY_FILE ?? join("secrets", "vault.key")),
    unlockedKeyFile: resolve(env.PD_UNLOCKED_KEY_FILE ?? defaultUnlocked()),
  };
}

export const dbFile = (p: Paths) => join(p.dataDir, "broker-break.db");
