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
}

export function resolvePaths(env: Record<string, string | undefined> = process.env): Paths {
  return {
    dataDir: resolve(env.PD_DATA_DIR ?? ".pd-data"),
    keyFile: resolve(env.PD_VAULT_KEY_FILE ?? join("secrets", "vault.key")),
  };
}

export const dbFile = (p: Paths) => join(p.dataDir, "broker-break.db");
