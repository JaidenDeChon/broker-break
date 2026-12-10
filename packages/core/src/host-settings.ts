import { audit, requirePerson } from "./audit";
import type { Context } from "./context";
import { PdError } from "./errors";
import { type HelperJob, hasPassphrase, helperStatus, requestHelperJob } from "./helper";
import { keyFileText, lockKey, readKey } from "./vault";

/**
 * Settings that live on the computer, not in the app: which optional
 * services Docker starts, whether a phone on the Wi-Fi may send a redacted
 * ID, and the ports. They're in .env next to compose.yaml, which the app
 * can't write, so a change is a plan the helper carries out (see
 * scripts/helper.sh). The app reads the current values from its own
 * environment, which Compose fills from that .env.
 */

export interface HostSettings {
  /** The local CAPTCHA model (the captcha-model profile's Ollama). */
  captchaModel: boolean;
  /** Adding a redacted ID from a phone on the same Wi-Fi. */
  phone: boolean;
  dashboardPort: number;
  phonePort: number;
}

const port = (v: string | undefined, fallback: number) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : fallback;
};
const profilesOf = (env: Record<string, string | undefined>) =>
  (env.PD_COMPOSE_PROFILES ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);

export function currentHostSettings(env: Record<string, string | undefined> = process.env): HostSettings {
  return {
    captchaModel: profilesOf(env).includes("captcha-model"),
    phone: Boolean(env.PD_PHONE_HOST?.trim()),
    dashboardPort: port(env.PD_DASHBOARD_PORT, 4321),
    phonePort: port(env.PD_PHONE_PORT, 4322),
  };
}

function checkPort(n: number, field: string) {
  if (!Number.isInteger(n) || n < 1024 || n > 65535) {
    throw new PdError("invalid_port", "Choose a port from 1024 to 65535.", { field });
  }
}

/**
 * The lines the helper reads: "env KEY=VALUE" for .env, "stop SERVICE" for
 * a service that's no longer wanted. "@lan" asks the helper for this
 * computer's address on the home network. The helper checks every line
 * against its own list again; this one only says what's wanted.
 */
export function hostPlan(change: Partial<HostSettings>, env: Record<string, string | undefined> = process.env) {
  const now = currentHostSettings(env);
  const next = { ...now, ...change };
  checkPort(next.dashboardPort, "dashboardPort");
  checkPort(next.phonePort, "phonePort");
  if (next.dashboardPort === next.phonePort) {
    throw new PdError("invalid_port", "The two ports have to be different.", { field: "phonePort" });
  }
  const profiles = profilesOf(env).filter((p) => p !== "captcha-model");
  if (next.captchaModel) profiles.push("captcha-model");
  const lines = [
    `env COMPOSE_PROFILES=${profiles.join(",")}`,
    `env PD_PHONE_BIND=${next.phone ? "0.0.0.0" : "127.0.0.1"}`,
    `env PD_PHONE_HOST=${next.phone ? "@lan" : ""}`,
    "env PD_PHONE_ASKED=1",
    `env PD_DASHBOARD_PORT=${next.dashboardPort}`,
    `env PD_PHONE_PORT=${next.phonePort}`,
  ];
  if (now.captchaModel && !next.captchaModel) lines.push("stop ollama");
  return { settings: next, plan: `${lines.join("\n")}\n` };
}

/** A person changes computer settings: the helper writes them and restarts what they touch. */
export function applyHostSettings(ctx: Context, change: Partial<HostSettings>, now = new Date()): HelperJob {
  const { plan } = hostPlan(change);
  return requestHelperJob(ctx, "apply", now, { plan });
}

/**
 * Settings > Passphrase: lock the key file with a passphrase (or a new one),
 * or take it off. The app makes the new key file from the key it has; the
 * helper puts it in secrets/vault.key and restarts Broker Break, which then
 * asks for the passphrase on the dashboard. The recovery code still works.
 */
export function setVaultPassphrase(ctx: Context, passphrase: string | null, now = new Date()): HelperJob {
  requirePerson(ctx.actor, "change the vault passphrase");
  const status = helperStatus(ctx, now);
  if (status.connected && Number(status.version ?? 0) < 3) {
    throw new PdError(
      "helper_outdated",
      "The helper on this computer is from an older version. Update Broker Break once under Settings > Updates; the new helper can do this.",
    );
  }
  if (passphrase === null && !hasPassphrase(ctx)) {
    throw new PdError("not_locked", "This install has no passphrase to take off.");
  }
  const key = readKey(ctx.paths);
  const text = passphrase === null ? keyFileText(key) : lockKey(key, passphrase);
  const job = requestHelperJob(ctx, "apply", now, { plan: `key ${text.trim()}\n` });
  audit(
    ctx.db,
    ctx.actor,
    passphrase === null ? "vault.passphrase_removed" : "vault.passphrase_set",
    "vault",
    null,
    {},
  );
  return job;
}
