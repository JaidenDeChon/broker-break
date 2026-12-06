import { existsSync, readFileSync } from "node:fs";

/**
 * A secret from the environment, else from its Compose secret file
 * (/run/secrets/<name>, or the path in `fileVar`). An empty variable counts as
 * unset. Returns "" when there's none.
 */
export function readSecret(
  name: string,
  vars: { env?: string; fileVar: string },
  env: Record<string, string | undefined> = process.env,
): string {
  const fromEnv = vars.env ? env[vars.env]?.trim() : "";
  if (fromEnv) return fromEnv;
  const file = env[vars.fileVar] || `/run/secrets/${name}`;
  return existsSync(file) ? readFileSync(file, "utf8").trim() : "";
}

/** The Have I Been Pwned key: HIBP_API_KEY, or the hibp_key secret. Empty means breach watch is off. */
export const readHibpKey = (env: Record<string, string | undefined> = process.env) =>
  readSecret("hibp_key", { env: "HIBP_API_KEY", fileVar: "PD_HIBP_KEY_FILE" }, env);
