#!/usr/bin/env bun
/**
 * Seeds GitHub tracking from scripts/tracker/plan.ts:
 * labels, milestones, issues (with sub-issues), and a GitHub Project board.
 *
 * Needs the GitHub CLI signed in as the repo owner, with the project scope:
 *   gh auth refresh -s project
 *   bun scripts/tracker/seed.ts [--repo owner/name] [--project "Broker Break"] [--no-project] [--dry-run]
 *
 * Pass --leave-done-open to create already-delivered items open, for a PR to close.
 *
 * Safe to re-run: issues are matched by the tracker id in their body, and
 * labels, milestones, the project and its items are reused if they exist.
 */
import { labels, milestones, type Phase, plan } from "./plan";

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const opt = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const dryRun = flag("dry-run");
/** Create delivered items open, so a pull request can close them. */
const leaveDoneOpen = flag("leave-done-open");
const withProject = !flag("no-project");
const projectTitle = opt("project") ?? "Broker Break";

function gh(cmd: string[], input?: string): string {
  const p = Bun.spawnSync(["gh", ...cmd], { stdin: input ? Buffer.from(input) : undefined });
  if (p.exitCode !== 0) {
    throw new Error(`gh ${cmd.join(" ")}\n${p.stderr.toString()}`);
  }
  return p.stdout.toString();
}
const ghJson = <T>(cmd: string[], input?: string): T => JSON.parse(gh(cmd, input)) as T;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (msg: string) => console.log(msg);

const repo =
  opt("repo") ?? ghJson<{ nameWithOwner: string }>(["repo", "view", "--json", "nameWithOwner"]).nameWithOwner;
const owner = repo.split("/")[0]!;
log(`Repo: ${repo}${dryRun ? " (dry run)" : ""}`);

const marker = (id: string) => `<!-- tracker-id: ${id} -->`;
const phaseLabel = (p: Phase) => `phase: ${p}`;

/* Labels */
const existingLabels = new Set(
  ghJson<{ name: string }[]>(["api", `repos/${repo}/labels?per_page=100`]).map((l) => l.name),
);
for (const l of labels) {
  if (dryRun) continue;
  const fields = ["-f", `color=${l.color}`, "-f", `description=${l.description}`];
  if (existingLabels.has(l.name)) {
    gh(["api", "-X", "PATCH", `repos/${repo}/labels/${encodeURIComponent(l.name)}`, ...fields]);
  } else {
    gh(["api", "-X", "POST", `repos/${repo}/labels`, "-f", `name=${l.name}`, ...fields]);
  }
}
log(`Labels: ${labels.length} ensured`);

/* Milestones */
const existingMilestones = ghJson<{ number: number; title: string }[]>([
  "api",
  `repos/${repo}/milestones?state=all&per_page=100`,
]);
const milestoneNumber = new Map<Phase, number>();
for (const m of milestones) {
  let found = existingMilestones.find((e) => e.title === m.title);
  if (!found && !dryRun) {
    found = ghJson([
      "api",
      "-X",
      "POST",
      `repos/${repo}/milestones`,
      "-f",
      `title=${m.title}`,
      "-f",
      `description=${m.description}`,
    ]);
    log(`Milestone created: ${m.title}`);
  }
  if (found) milestoneNumber.set(m.phase, found.number);
}

/* Existing issues, by tracker id */
type Issue = { number: number; id: number; html_url: string; body: string | null; pull_request?: unknown };
const existing = new Map<string, Issue>();
for (let page = 1; ; page++) {
  const batch = ghJson<Issue[]>(["api", `repos/${repo}/issues?state=all&per_page=100&page=${page}`]);
  for (const i of batch) {
    if (i.pull_request) continue;
    const m = i.body?.match(/<!-- tracker-id: ([\w-]+) -->/);
    if (m) existing.set(m[1]!, i);
  }
  if (batch.length < 100) break;
}
log(`Existing tracked issues: ${existing.size}`);

/* Issues */
const issues = new Map<string, Issue>();
let created = 0;
for (const item of plan) {
  const have = existing.get(item.id);
  if (have) {
    issues.set(item.id, have);
    continue;
  }
  if (dryRun) {
    log(`would create: ${item.title}`);
    continue;
  }
  const payload = {
    title: item.title,
    body: `${item.done ? item.body.replaceAll("- [ ]", "- [x]") : item.body}\n\n${marker(item.id)}`,
    labels: [phaseLabel(item.phase), `area: ${item.area}`, ...(item.labels ?? [])],
    milestone: milestoneNumber.get(item.phase),
  };
  const issue = ghJson<Issue>(["api", "-X", "POST", `repos/${repo}/issues`, "--input", "-"], JSON.stringify(payload));
  if (item.done && !leaveDoneOpen) {
    gh([
      "api",
      "-X",
      "PATCH",
      `repos/${repo}/issues/${issue.number}`,
      "-f",
      "state=closed",
      "-f",
      "state_reason=completed",
    ]);
  }
  issues.set(item.id, issue);
  created++;
  log(`#${issue.number} ${item.title}`);
  await sleep(1200); // stay under GitHub's secondary rate limit for content creation
}
log(`Issues created: ${created}`);

/* Sub-issues */
if (!dryRun) {
  for (const item of plan) {
    if (!item.parent) continue;
    const parent = issues.get(item.parent);
    const child = issues.get(item.id);
    if (!parent || !child) continue;
    try {
      gh(["api", "-X", "POST", `repos/${repo}/issues/${parent.number}/sub_issues`, "-F", `sub_issue_id=${child.id}`]);
    } catch (e) {
      // Already attached is fine; anything else is worth seeing.
      if (!String(e).includes("already")) console.warn(String(e).split("\n").slice(0, 2).join(" "));
    }
  }
  log("Sub-issues linked");
}

/* GitHub Project */
if (withProject && !dryRun) {
  const list = ghJson<{ projects: { number: number; title: string; id: string }[] }>([
    "project",
    "list",
    "--owner",
    owner,
    "--format",
    "json",
    "--limit",
    "100",
  ]);
  type Project = { number: number; title: string; id: string };
  const found = list.projects.find((p) => p.title === projectTitle);
  const project: Project =
    found ?? ghJson<Project>(["project", "create", "--owner", owner, "--title", projectTitle, "--format", "json"]);
  if (!found) log(`Project created: ${projectTitle}`);
  try {
    gh(["project", "link", String(project.number), "--owner", owner, "--repo", repo]);
  } catch {
    /* already linked */
  }

  type Field = { id: string; name: string; options?: { id: string; name: string }[] };
  const fields = () =>
    ghJson<{ fields: Field[] }>(["project", "field-list", String(project.number), "--owner", owner, "--format", "json"])
      .fields;
  const phaseNames: Record<Phase, string> = {
    "1": "Phase 1",
    "2": "Phase 2",
    "3": "Phase 3",
    "4": "Phase 4",
    later: "Later",
  };
  if (!fields().some((f) => f.name === "Phase")) {
    gh([
      "project",
      "field-create",
      String(project.number),
      "--owner",
      owner,
      "--name",
      "Phase",
      "--data-type",
      "SINGLE_SELECT",
      "--single-select-options",
      Object.values(phaseNames).join(","),
    ]);
  }
  const phaseField = fields().find((f) => f.name === "Phase")!;

  const items = ghJson<{ items: { id: string; content?: { url?: string } }[] }>([
    "project",
    "item-list",
    String(project.number),
    "--owner",
    owner,
    "--format",
    "json",
    "--limit",
    "1000",
  ]).items;
  const itemByUrl = new Map(items.map((i) => [i.content?.url, i.id]));

  let added = 0;
  for (const item of plan) {
    const issue = issues.get(item.id);
    if (!issue) continue;
    let itemId = itemByUrl.get(issue.html_url);
    if (!itemId) {
      itemId = ghJson<{ id: string }>([
        "project",
        "item-add",
        String(project.number),
        "--owner",
        owner,
        "--url",
        issue.html_url,
        "--format",
        "json",
      ]).id;
      added++;
      const option = phaseField.options?.find((o) => o.name === phaseNames[item.phase]);
      if (option) {
        gh([
          "project",
          "item-edit",
          "--id",
          itemId,
          "--project-id",
          project.id,
          "--field-id",
          phaseField.id,
          "--single-select-option-id",
          option.id,
        ]);
      }
    }
  }
  log(`Project items added: ${added}`);
  log(`Project: https://github.com/users/${owner}/projects/${project.number}`);
}

log("Done.");
