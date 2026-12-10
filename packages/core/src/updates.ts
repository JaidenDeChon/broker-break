import { z } from "zod";

/**
 * Is there a newer Broker Break? The installer stamps the image with the
 * commit it was built from (PD_VERSION); this asks GitHub what has been
 * merged since. GitHub sees this computer's address, as with any visit, and
 * nothing else.
 */

export const SOURCE_REPO = "JaidenDeChon/broker-break";
const BRANCH = "main";

export interface Change {
  title: string;
  date: string;
  url: string;
}

export interface UpdateInfo {
  /** The commit this install was built from, or null when it wasn't stamped (an older install, or a dev build). */
  current: string | null;
  /** The newest commit on GitHub. */
  latest: Change & { sha: string };
  /** How many changes this install is missing; null when it's unknown, or more than 100 behind. */
  behind: number | null;
  /** The newest changes this install doesn't have, newest first (at most 30). */
  changes: Change[];
  checkedAt: string;
}

/** The commit the image was built from. Only a full commit hash counts. */
export function installedVersion(env: Record<string, string | undefined> = process.env): string | null {
  const v = env.PD_VERSION?.trim().toLowerCase() ?? "";
  return /^[0-9a-f]{40}$/.test(v) ? v : null;
}

const Commit = z.object({
  sha: z.string(),
  html_url: z.string(),
  commit: z.object({ message: z.string(), committer: z.object({ date: z.string() }).nullable() }),
});
/** How far back to look for this install's commit; beyond that, "more than this many". */
const LOOK_BACK = 100;

const change = (c: z.infer<typeof Commit>): Change & { sha: string } => ({
  sha: c.sha,
  // A squash merge's first line is the pull request's title, like "Change the dashboard password (#179)".
  title: c.commit.message.split("\n")[0] ?? "",
  date: c.commit.committer?.date ?? "",
  url: c.html_url,
});

/** One request: the newest commits on main, newest first. */
export async function checkForUpdate(
  current = installedVersion(),
  fetchFn: typeof fetch = fetch,
  now = new Date(),
): Promise<UpdateInfo> {
  const res = await fetchFn(`https://api.github.com/repos/${SOURCE_REPO}/commits?sha=${BRANCH}&per_page=${LOOK_BACK}`, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "broker-break" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`GitHub answered ${res.status}.`);
  const commits = z
    .array(Commit)
    .min(1)
    .parse(await res.json())
    .map(change);
  const latest = commits[0]!;
  // Where this install's commit is in the list is how many it's missing; not in it, more than LOOK_BACK (or unknown).
  const at = current ? commits.findIndex((c) => c.sha === current) : -1;
  const behind = at >= 0 ? at : null;
  const missing = behind === null ? (current ? commits : []) : commits.slice(0, behind);
  return { current, latest, behind, changes: missing.slice(0, 30), checkedAt: now.toISOString() };
}
