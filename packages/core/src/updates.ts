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
  /** How many changes this install is missing; null when that can't be told. */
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
const Compare = z.object({ status: z.string(), ahead_by: z.number(), commits: z.array(Commit) });

const change = (c: z.infer<typeof Commit>): Change & { sha: string } => ({
  sha: c.sha,
  // A squash merge's first line is the pull request's title, like "Change the dashboard password (#179)".
  title: c.commit.message.split("\n")[0] ?? "",
  date: c.commit.committer?.date ?? "",
  url: c.html_url,
});

async function github(path: string, fetchFn: typeof fetch) {
  const res = await fetchFn(`https://api.github.com/repos/${SOURCE_REPO}/${path}`, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "broker-break" },
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GitHub answered ${res.status}.`);
  return res.json();
}

export async function checkForUpdate(
  current = installedVersion(),
  fetchFn: typeof fetch = fetch,
  now = new Date(),
): Promise<UpdateInfo> {
  const latest = change(Commit.parse(await github(`commits/${BRANCH}`, fetchFn)));
  const base = { current, latest, checkedAt: now.toISOString() };
  if (!current) return { ...base, behind: null, changes: [] };
  if (current === latest.sha) return { ...base, behind: 0, changes: [] };
  // A commit GitHub doesn't know (a local build of unpushed work) can't be compared.
  const raw = await github(`compare/${current}...${BRANCH}`, fetchFn);
  if (!raw) return { ...base, behind: null, changes: [] };
  const cmp = Compare.parse(raw);
  return {
    ...base,
    behind: cmp.ahead_by,
    changes: cmp.commits.map(change).reverse().slice(0, 30),
  };
}
