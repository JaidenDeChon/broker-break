import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FIREFOX_PRIVACY_SIGNAL_PREFS } from "@broker-break/core/browser-profile";

/**
 * Global Privacy Control in the agent's browser: a signal that tells each
 * site not to sell or share what it sees (setting "agent.privacy_signal").
 *
 * - Camoufox: on for the whole run, through Firefox's own setting.
 * - Chromium, and Chrome on the person's computer: only while the agent has
 *   an opt-out. Chromium has no setting for it, so it's added from outside
 *   (privacy-signal.cjs), and a site's bot check could take that for a
 *   program. Searches, where most blocks happen, go without it.
 */

/** The jobs that carry it in Chromium: filing an opt-out, and opening its confirmation link. */
const SIGNAL_JOBS: readonly string[] = ["optout", "confirm"];

/** In a run's output folder: there while Chromium should send the signal. */
export const PRIVACY_SIGNAL_FILE = ".privacy-signal";
/** In a run's output folder: why privacy-signal.cjs couldn't change it. */
export const PRIVACY_SIGNAL_NOTE = ".privacy-signal-failed";
/** The page script the MCP server loads. */
export const PRIVACY_SIGNAL_SCRIPT = join(import.meta.dir, "privacy-signal.cjs");

/** Sets the signal for the job about to start, before the agent hears about it. */
export function signalForJob(outputDir: string, jobKind: string | undefined, enabled: boolean) {
  const file = join(outputDir, PRIVACY_SIGNAL_FILE);
  if (enabled && jobKind && SIGNAL_JOBS.includes(jobKind)) writeFileSync(file, "", { mode: 0o600 });
  else rmSync(file, { force: true });
}

/** Why the browser couldn't send the signal, as a run-log note, or null when nothing went wrong. */
export function privacySignalNote(outputDir: string): { summary: string; body: string } | null {
  const file = join(outputDir, PRIVACY_SIGNAL_NOTE);
  if (!existsSync(file)) return null;
  const why = [...new Set(readFileSync(file, "utf8").split("\n").filter(Boolean))].slice(0, 3).join("\n");
  return {
    summary: "The browser couldn't tell sites not to sell or share data",
    body: `The run carried on without the Global Privacy Control signal. Opt-outs work the same without it. What went wrong:\n${why}`,
  };
}

const CONFIG = /^CAMOU_CONFIG_(\d+)$/;

/**
 * Camoufox's launch options with the signal on. Its fingerprint, kept in
 * CAMOU_CONFIG_<n> pieces, may answer navigator.globalPrivacyControl itself,
 * so that answer is made to match the header.
 */
export function withPrivacySignal<T extends { env: Record<string, string>; firefoxUserPrefs: Record<string, unknown> }>(
  launch: T,
): T {
  const pieces = Object.keys(launch.env)
    .filter((k) => CONFIG.test(k))
    .sort((a, b) => Number(CONFIG.exec(a)![1]) - Number(CONFIG.exec(b)![1]));
  const env = { ...launch.env };
  let rest = pieces
    .map((k) => launch.env[k])
    .join("")
    .replace(/("navigator\.globalPrivacyControl":\s*)(?:false|null)/, "$1true");
  // No answer gets longer, so it fits the same pieces.
  for (const k of pieces) {
    const size = launch.env[k]!.length;
    env[k] = rest.slice(0, size);
    rest = rest.slice(size);
  }
  return { ...launch, env, firefoxUserPrefs: { ...launch.firefoxUserPrefs, ...FIREFOX_PRIVACY_SIGNAL_PREFS } };
}
