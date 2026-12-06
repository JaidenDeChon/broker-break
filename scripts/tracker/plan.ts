/**
 * The project plan as data. `seed.ts` turns this into GitHub labels,
 * milestones, issues, sub-issues and a GitHub Project board.
 *
 * Sources: the architecture plan (v0.1) and the opt-out playbook (v1),
 * both dated 2026-12-05. Edit this file and re-run the seed script to add
 * items; existing issues are matched by `id` and left alone.
 */

export type Phase = "1" | "2" | "3" | "4" | "later";

export interface PlanItem {
  /** Stable key, stored in the issue body so re-runs skip existing issues. */
  id: string;
  title: string;
  phase: Phase;
  area: Area;
  labels?: string[];
  /** Id of the parent item; the issue is attached as a sub-issue. */
  parent?: string;
  body: string;
  /** Tracked but switched off in the app (other states in v1). */
  disabled?: boolean;
  /** Already delivered: created closed, with its checklist ticked. */
  done?: boolean;
}

export type Area =
  | "infra"
  | "core"
  | "cli"
  | "catalog"
  | "agents"
  | "messaging"
  | "server"
  | "web"
  | "docs"
  | "jurisdictions";

export const labels: { name: string; color: string; description: string }[] = [
  { name: "phase: 1", color: "0e8a16", description: "Phase 1: Foundations" },
  { name: "phase: 2", color: "1d76db", description: "Phase 2: Find exposures" },
  { name: "phase: 3", color: "5319e7", description: "Phase 3: Remove" },
  { name: "phase: 4", color: "b60205", description: "Phase 4: Dashboard and monitoring" },
  { name: "phase: later", color: "c5def5", description: "After v1" },
  { name: "area: infra", color: "ededed", description: "Docker, CI, install scripts" },
  { name: "area: core", color: "ededed", description: "Core library: vault, data model, jobs" },
  { name: "area: cli", color: "ededed", description: "The pd CLI and MCP server" },
  { name: "area: catalog", color: "ededed", description: "Broker YAML catalog" },
  { name: "area: agents", color: "ededed", description: "AGENTS.md and agent playbooks" },
  { name: "area: messaging", color: "ededed", description: "Discord, SMS, email (IMAP)" },
  { name: "area: server", color: "ededed", description: "Hono API and scheduler" },
  { name: "area: web", color: "ededed", description: "React dashboard" },
  { name: "area: docs", color: "ededed", description: "README and guides" },
  { name: "area: jurisdictions", color: "ededed", description: "Per-state plans and legal levers" },
  { name: "epic", color: "3e4b9e", description: "Groups sub-issues" },
  { name: "spike", color: "fbca04", description: "Time-boxed check of a risky assumption" },
  { name: "broker", color: "d4c5f9", description: "One data broker in the catalog" },
  { name: "tier: 1", color: "f9d0c4", description: "Highest-exposure brokers, do first" },
  { name: "tier: 2", color: "fef2c0", description: "Second-wave brokers" },
  { name: "tier: 3", color: "e6e6e6", description: "Long-tail brokers" },
  { name: "state plan", color: "bfdadc", description: "A state's opt-out plan" },
  { name: "disabled in v1", color: "cccccc", description: "Tracked, but switched off in v1" },
];

export const milestones: { phase: Phase; title: string; description: string }[] = [
  {
    phase: "1",
    title: "Phase 1: Foundations",
    description:
      "Repo, Docker image, CI, encrypted vault, data model, pd CLI, AGENTS.md. Gate: one person stored, encrypted, via the CLI.",
  },
  {
    phase: "2",
    title: "Phase 2: Find exposures",
    description:
      "Broker YAML catalog, pd next and pd report, scan playbook, match review. Gate: an agent scans one person end to end.",
  },
  {
    phase: "3",
    title: "Phase 3: Remove",
    description:
      "Opt-out playbooks, email confirmations, human task inbox and Discord messages, evidence capture. Gate: first removals confirmed by recheck.",
  },
  {
    phase: "4",
    title: "Phase 4: Dashboard and monitoring",
    description:
      "shadcn dashboard, scheduled rechecks, reappearance alerts, install scripts, docs. Gate: v1 release, household runs unattended.",
  },
  {
    phase: "later",
    title: "Later",
    description: "Other states, more agents and channels, extras. Tracked now, built after v1.",
  },
];

const items: PlanItem[] = [];
const add = (i: PlanItem) => items.push(i);

/* ------------------------------------------------------------------ */
/* Phase 1: Foundations                                                */
/* ------------------------------------------------------------------ */

add({
  id: "p1-epic",
  title: "Phase 1: Foundations",
  phase: "1",
  area: "core",
  labels: ["epic"],
  body: `Gate: **one person stored, encrypted, via the CLI.**

Repo, Docker image, CI, encrypted vault, data model, \`pd\` CLI, and the AGENTS.md contract.`,
});

add({
  id: "p1-monorepo",
  done: true,
  parent: "p1-epic",
  title: "Set up the Bun workspace monorepo",
  phase: "1",
  area: "infra",
  body: `Bun workspaces for \`packages/core\`, \`packages/cli\`, \`packages/server\`, \`packages/web\`, and the \`brokers/\` catalog.

- [ ] Root \`package.json\` with workspaces, strict \`tsconfig\`
- [ ] Lint and format (Biome)
- [ ] \`bun test\` runs across packages
- [ ] AGPL-3.0 LICENSE, README with "not legal advice", SECURITY.md`,
});

add({
  id: "p1-docker",
  done: true,
  parent: "p1-epic",
  title: "Docker image and Compose file",
  phase: "1",
  area: "infra",
  body: `One image with Bun inside. Users install only Docker.

- [ ] Multi-stage Dockerfile on the official Bun image
- [ ] Compose: named volume at \`/data\`, \`secrets/vault.key\` passed as a Compose secret
- [ ] Port published on \`127.0.0.1\` only
- [ ] \`restart: unless-stopped\`
- [ ] Data location setting: named volume (default) or a chosen folder mounted at \`/data\`, with a warning on macOS and Windows about file locking`,
});

add({
  id: "p1-ci",
  done: true,
  parent: "p1-epic",
  title: "CI: typecheck, lint, test, Docker build",
  phase: "1",
  area: "infra",
  body: `GitHub Actions on pull requests and pushes to main.

- [ ] \`bun install --frozen-lockfile\`, typecheck, lint, \`bun test\`
- [ ] Build the Docker image
- [ ] Validate every broker YAML file against the schema`,
});

add({
  id: "p1-spike-cipher",
  done: true,
  parent: "p1-epic",
  title: "Spike: load SQLite3 Multiple Ciphers into Bun's SQLite",
  phase: "1",
  area: "core",
  labels: ["spike"],
  body: `The plan encrypts the whole database with SQLite3 Multiple Ciphers loaded into \`bun:sqlite\`.

- [ ] Confirm it loads inside the Docker image on amd64 and arm64
- [ ] If it does not, fall back to field-level encryption only (libsodium), and record the decision in the README`,
});

add({
  id: "p1-spike-playwright",
  done: true,
  parent: "p1-epic",
  title: "Spike: Playwright with Chromium under Bun in the image",
  phase: "1",
  area: "infra",
  labels: ["spike"],
  body: `Agents browse with Playwright.

- [ ] Launch Chromium from Bun inside the container
- [ ] If Bun falls short, run the browser part on Node inside the same image`,
});

add({
  id: "p1-vault",
  done: true,
  parent: "p1-epic",
  title: "Encrypted vault: key file, recovery phrase, field encryption",
  phase: "1",
  area: "core",
  body: `- [ ] \`pd init\` creates a random 32-byte vault key in \`secrets/vault.key\` (outside the data volume)
- [ ] Show the key once as a recovery phrase; \`pd init --recover\` restores from it
- [ ] Encrypt identifier values per field (XChaCha20-Poly1305 via libsodium)
- [ ] Never log decrypted values`,
});

add({
  id: "p1-schema",
  done: true,
  parent: "p1-epic",
  title: "Data model: SQLite schema and migrations",
  phase: "1",
  area: "core",
  body: `Ten tables: person, identifier, broker, scan, listing, removal_request, task, event, settings, message.

- [ ] Drizzle schema and migrations
- [ ] Listing status machine: found → pending_approval → submitted → awaiting_confirmation → removed; reappeared; needs_human; failed
- [ ] Tests for the status transitions`,
});

add({
  id: "p1-cli",
  done: true,
  parent: "p1-epic",
  title: "pd CLI: init, person add/list/edit, status",
  phase: "1",
  area: "cli",
  body: `JSON output on every command so agents parse results.

- [ ] \`pd init\`
- [ ] \`pd person add / list / edit / remove\` with identifiers (name, alias, email, phone, address, dob, relative)
- [ ] Consent required before a person is active
- [ ] Jurisdiction: Arizona enabled, every other state rejected as "not supported yet"
- [ ] \`pd status\`
- [ ] Every read of personal data writes an audit event`,
});

add({
  id: "p1-agents-md",
  done: true,
  parent: "p1-epic",
  title: "AGENTS.md contract and CLAUDE.md pointer",
  phase: "1",
  area: "agents",
  body: `The contract every agent reads first.

- [ ] Goal, rules (never invent identifiers, never solve CAPTCHAs, stop on ID requests, log every action through the CLI)
- [ ] The main loop: \`pd next\` → browse → \`pd report\` → repeat
- [ ] CLAUDE.md points to AGENTS.md`,
});

add({
  id: "p1-catalog-schema",
  done: true,
  parent: "p1-epic",
  title: "Broker catalog YAML schema and validator",
  phase: "1",
  area: "catalog",
  body: `One YAML file per broker in \`brokers/\`, written fresh for this repo. BADBOOL is cited as a source, not copied.

- [ ] Zod schema (slug, name, domain, category, tier, parent, search, opt_out, recheck_days, jurisdictions, sources)
- [ ] Loader with clear errors
- [ ] Example broker file and test
- [ ] CREDITS section citing BADBOOL`,
});

/* ------------------------------------------------------------------ */
/* Phase 2: Find exposures                                             */
/* ------------------------------------------------------------------ */

add({
  id: "p2-epic",
  title: "Phase 2: Find exposures",
  phase: "2",
  area: "core",
  labels: ["epic"],
  body: "Gate: **an agent scans one person end to end.**",
});

add({
  id: "p2-catalog-epic",
  parent: "p2-epic",
  title: "Write the broker catalog (about 30 sites)",
  phase: "2",
  area: "catalog",
  labels: ["epic"],
  body: "One sub-issue per broker. Each file is written fresh, with opt-out URL and steps checked on the live site, and cites its sources.",
});

add({
  id: "p2-sync",
  parent: "p2-epic",
  title: "pd brokers sync: load the catalog into the database",
  phase: "2",
  area: "cli",
  body: "- [ ] Load `brokers/*.yaml` into the broker table with `catalog_version`\n- [ ] Report added, changed, and removed brokers as JSON",
});

add({
  id: "p2-next-report",
  parent: "p2-epic",
  title: "Job engine: pd next and pd report",
  phase: "2",
  area: "core",
  body: `- [ ] \`pd next [--person] [--kind scan|optout|confirm]\` returns the next due job with only the identifiers that job needs
- [ ] \`pd report <job-id> --result ... --evidence <file>\` records the outcome and advances status
- [ ] Least data per job, logged in the audit table
- [ ] Parent companies first (Intelius/PeopleConnect, BeenVerified, Whitepages, Spokeo, SmartBackgroundChecks, Radaris)`,
});

add({
  id: "p2-scan-skill",
  parent: "p2-epic",
  title: "Scan playbook: agents/skills/scan.md",
  phase: "2",
  area: "agents",
  body: "- [ ] Exact commands to run\n- [ ] How to search (name + city/state, then phone and email)\n- [ ] How to judge a match and record evidence",
});

add({
  id: "p2-match",
  parent: "p2-epic",
  title: "Match confidence and review tasks",
  phase: "2",
  area: "core",
  body: "Wrong matches would opt out someone else. New matches get a confidence score; low-confidence ones become `review_match` tasks.",
});

add({
  id: "p2-mcp",
  parent: "p2-epic",
  title: "pd mcp: expose the CLI as an MCP server",
  phase: "2",
  area: "cli",
  body: "Same commands as tools, over HTTP on localhost, using the MCP TypeScript SDK.",
});

add({
  id: "p2-wrapper",
  parent: "p2-epic",
  title: "Host pd wrapper for agents outside the container",
  phase: "2",
  area: "cli",
  body: "A small script on the host that forwards `pd` commands into the container, so Claude Code in a terminal or an Ollama agent can use it.",
});

add({
  id: "p2-agent-container",
  parent: "p2-epic",
  title: "Run Claude Code inside the container",
  phase: "2",
  area: "agents",
  body: '- [ ] Claude Code CLI in the image\n- [ ] Long-lived token stored beside the vault key\n- [ ] `claude -p "follow AGENTS.md"` runs a scan loop',
});

/* Brokers */
type Broker = { slug: string; name: string; tier: 1 | 2 | 3; method: string; needs: string; note?: string };
const brokers: Broker[] = [
  {
    slug: "beenverified",
    name: "BeenVerified",
    tier: 1,
    method: "Web form + email link",
    needs: "Email; one opt-out per email",
    note: "Parent of PeopleLooker and PeopleSmart. Use plus-addressing or a second inbox for a second listing.",
  },
  {
    slug: "checkpeople",
    name: "CheckPeople",
    tier: 1,
    method: "Web form (Right to Know request on privacy page)",
    needs: "Full legal name, DOB, email",
  },
  {
    slug: "clustal",
    name: "Clustal",
    tier: 1,
    method: "Web form + email link",
    needs: "Record URL, email; one email per listing",
  },
  {
    slug: "intelius",
    name: "Intelius / PeopleConnect",
    tier: 1,
    method: "Suppression portal, email, or phone",
    needs: "Email; may ask to confirm address or phone",
    note: "Parent of about 17 brands (TruthFinder, Instant Checkmate, ZabaSearch, AnyWho, US Search...). Classmates needs its membership cancelled separately.",
  },
  {
    slug: "menstoppingviolence",
    name: "Men Stopping Violence",
    tier: 1,
    method: "Web form + email link",
    needs: "Record URL, email",
  },
  {
    slug: "mylife",
    name: "MyLife",
    tier: 1,
    method: "Web form, or email privacy@mylife.com",
    needs: "Profile URL, name",
    note: "Pushes for a call or ID. Email first; never upload ID without the person's approval.",
  },
  {
    slug: "smartbackgroundchecks",
    name: "SmartBackgroundChecks",
    tier: 1,
    method: "Web form",
    needs: "Record selection",
    note: "May also clear PeopleFinders.",
  },
  {
    slug: "spokeo",
    name: "Spokeo",
    tier: 1,
    method: "Web form + email link",
    needs: "Profile URL, email",
    note: "Also covers FreePeopleDirectory. The $1 trial check needs the person's approval.",
  },
  { slug: "thatsthem", name: "That's Them", tier: 1, method: "Web form", needs: "Record details" },
  {
    slug: "whitepages",
    name: "Whitepages",
    tier: 1,
    method: "Web form + automated phone call with a code",
    needs: "A phone number to receive the call",
    note: "Hand the call to the person. Also covers 411.com. Check Whitepages Premium afterward.",
  },
  { slug: "acxiom", name: "Acxiom", tier: 1, method: "Web form or phone", needs: "Name, address, email" },
  {
    slug: "ancestry",
    name: "Ancestry",
    tier: 1,
    method: "Email record URLs, or form",
    needs: "Free account, record URLs",
  },
  { slug: "familytreenow", name: "FamilyTreeNow", tier: 1, method: "Web form", needs: "Record selection" },
  {
    slug: "fastpeoplesearch",
    name: "FastPeopleSearch",
    tier: 1,
    method: "Web form with captcha",
    needs: "Record selection, email",
  },
  { slug: "usphonebook", name: "USPhoneBook", tier: 1, method: "Web form; email if it hangs", needs: "Phone number" },
  { slug: "radaris", name: "Radaris", tier: 2, method: "Web form + email link + captchas", needs: "Email" },
  {
    slug: "peoplefinders",
    name: "PeopleFinders",
    tier: 2,
    method: "Public Records Removal form + email link",
    needs: "Name, email, DOB, address",
  },
  {
    slug: "truepeoplesearch",
    name: "TruePeopleSearch",
    tier: 2,
    method: "Web form, several captchas",
    needs: "Name, city/state, email",
  },
  {
    slug: "cyberbackgroundchecks",
    name: "CyberBackgroundChecks",
    tier: 2,
    method: "Web form",
    needs: "Record selection",
  },
  { slug: "usapeoplesearch", name: "USA People Search", tier: 2, method: "Web form", needs: "Record selection" },
  { slug: "searchpeoplefree", name: "SearchPeopleFree", tier: 2, method: "Web form", needs: "Record selection" },
  { slug: "peoplesearchnow", name: "PeopleSearchNow", tier: 2, method: "Web form", needs: "Record selection" },
  { slug: "infotracer", name: "InfoTracer", tier: 2, method: "Web form, or mail/fax", needs: "Name, address" },
  { slug: "veripages", name: "Veripages", tier: 2, method: "Web form + email link", needs: "Profile URL, email" },
  {
    slug: "voterrecords",
    name: "VoterRecords",
    tier: 2,
    method: "Web form + email link",
    needs: "Record URL",
    note: "Reappears with new voter files.",
  },
  { slug: "socialcatfish", name: "Social Catfish", tier: 2, method: "Web form + email link", needs: "URLs, email" },
  {
    slug: "lexisnexis",
    name: "LexisNexis",
    tier: 2,
    method: "Web form; public-records suppression needs documents",
    needs: "Name, address, DOB",
    note: "ID upload needs the person's approval.",
  },
  { slug: "zoominfo", name: "ZoomInfo", tier: 3, method: "Web form + emailed code", needs: "Work email" },
  {
    slug: "pimeyes",
    name: "PimEyes",
    tier: 3,
    method: "Web form",
    needs: "Face photo + redacted photo ID",
    note: "ID upload needs the person's approval each time unless the auto-send setting is on.",
  },
  {
    slug: "google-results-about-you",
    name: "Google Results About You",
    tier: 3,
    method: "Deindex request in the Google account dashboard",
    needs: "Google account",
  },
];

for (const b of brokers) {
  add({
    id: `broker-${b.slug}`,
    parent: "p2-catalog-epic",
    title: `Broker: ${b.name}`,
    phase: "2",
    area: "catalog",
    labels: ["broker", `tier: ${b.tier}`],
    body: `Add \`brokers/${b.slug}.yaml\`.

- **Opt-out method (from the playbook, confirm on the live site):** ${b.method}
- **Needs from the person:** ${b.needs}${b.note ? `\n- **Notes:** ${b.note}` : ""}

- [ ] Search URL and match hints
- [ ] Opt-out URL, fields, email-confirm and ID flags
- [ ] Real turnaround and reappearance times from the first run, replacing the playbook's guesses
- [ ] Sources cited`,
  });
}

add({
  id: "broker-long-tail",
  parent: "p2-catalog-epic",
  title: "Brokers: tier 3 long tail",
  phase: "2",
  area: "catalog",
  labels: ["broker", "tier: 3"],
  body: "Archives, EveryJoe, FamilySearch, FreePeopleDirectory, National Public Data, PeopleByName, PrivateEye, PrivateRecords, PropertyRecs, Searchbug, SearchQuarry, SpyFly, TruePeopleSearch.net, UNPAN, UnMask, United States Phone Book. Split into one issue per site when work starts.",
});

/* ------------------------------------------------------------------ */
/* Phase 3: Remove                                                     */
/* ------------------------------------------------------------------ */

add({
  id: "p3-epic",
  title: "Phase 3: Remove",
  phase: "3",
  area: "core",
  labels: ["epic"],
  body: "Gate: **first removals confirmed by recheck.**",
});

add({
  id: "p3-optout-skill",
  parent: "p3-epic",
  title: "Opt-out playbook: agents/skills/opt-out.md",
  phase: "3",
  area: "agents",
  body: "How to submit each method (form, email, mail, phone), what to record, and the request wording for Arizona (the site's own policy, no legal claim).",
});
add({
  id: "p3-confirm-skill",
  parent: "p3-epic",
  title: "Email confirmation playbook and IMAP reader",
  phase: "3",
  area: "messaging",
  body: "- [ ] One email alias per person; read only that inbox over IMAP\n- [ ] `agents/skills/confirm-email.md`\n- [ ] Match confirmation emails to requests and click the link",
});
add({
  id: "p3-recheck-skill",
  parent: "p3-epic",
  title: "Recheck playbook: agents/skills/recheck.md",
  phase: "3",
  area: "agents",
  body: "Re-search after the turnaround; move to removed or back to submitted/failed.",
});
add({
  id: "p3-tasks",
  parent: "p3-epic",
  title: "Human task inbox: pd task list / done",
  phase: "3",
  area: "cli",
  body: "Tasks for captcha, phone, id_upload, approve, review_match. A done task lets the agent continue.",
});
add({
  id: "p3-discord",
  parent: "p3-epic",
  title: "Discord bot for human steps, with replies",
  phase: "3",
  area: "messaging",
  body: '- [ ] Send a message per task and pause the job\n- [ ] A reply ("done", "skip", a code, "yes"/"no") closes the task\n- [ ] Store messages in the `message` table',
});
add({
  id: "p3-redacted-id",
  parent: "p3-epic",
  title: "Redacted ID: ask first, with an auto-send setting",
  phase: "3",
  area: "core",
  body: 'Ask by default. Setting "Send redacted ID without asking" turns that off. Every permission message ends with a line saying the setting exists and where to change it.',
});
add({
  id: "p3-evidence",
  parent: "p3-epic",
  title: "Encrypted evidence capture",
  phase: "3",
  area: "core",
  body: "Screenshots and HTML snapshots encrypted before they touch disk, linked to listings and requests.",
});
add({
  id: "p3-parents",
  parent: "p3-epic",
  title: "Parent-company spot checks",
  phase: "3",
  area: "agents",
  body: "After each parent opt-out, spot-check two child brands to confirm the removal carried over.",
});
add({
  id: "p3-tricky",
  parent: "p3-epic",
  title: "Tricky sites: Whitepages call, MyLife, BeenVerified, Spokeo, Ancestry",
  phase: "3",
  area: "agents",
  body: "Queue these as human steps instead of failing. See the playbook's Tricky sites section.",
});

/* ------------------------------------------------------------------ */
/* Phase 4: Dashboard and monitoring                                   */
/* ------------------------------------------------------------------ */

add({
  id: "p4-epic",
  title: "Phase 4: Dashboard and monitoring",
  phase: "4",
  area: "web",
  labels: ["epic"],
  body: "Gate: **v1 release, household runs unattended.**",
});

add({
  id: "p4-api",
  parent: "p4-epic",
  title: "Hono API with session login",
  phase: "4",
  area: "server",
  body: "Localhost-only API over the core library. `pd serve` starts it with the dashboard.",
});
add({
  id: "p4-shell",
  parent: "p4-epic",
  title: "Dashboard shell: React, Vite, shadcn/ui, TanStack Router and Query",
  phase: "4",
  area: "web",
  body: "App shell, navigation, and data fetching.",
});
add({
  id: "p4-themes",
  parent: "p4-epic",
  title: "Six themes",
  phase: "4",
  area: "web",
  body: "OLED dark, dark (charcoal), light, sepia light, high-contrast light, high-contrast dark. Follow the system preference on first run. WCAG AA for all, AAA for the high-contrast pair.",
});
add({
  id: "p4-first-run",
  parent: "p4-epic",
  title: "First-run notice",
  phase: "4",
  area: "web",
  body: "Plain-language notice before setup, kept under Settings. Draft copy is in the architecture plan.",
});
add({
  id: "p4-overview",
  parent: "p4-epic",
  title: "Household overview",
  phase: "4",
  area: "web",
  body: "A card per person: open listings, removals this month, human steps waiting.",
});
add({
  id: "p4-board",
  parent: "p4-epic",
  title: "Swimlane tracking board with listing drawer",
  phase: "4",
  area: "web",
  body: "Lanes: found, submitted, needs you, removed, reappeared, failed. Cards show domain, person, date found, days in lane. The drawer shows URL, screenshots, fields, requests, confirmation numbers, history.",
});
add({
  id: "p4-trend",
  parent: "p4-epic",
  title: "Exposure trend chart",
  phase: "4",
  area: "web",
  body: "Open listings over time per person (Recharts).",
});
add({
  id: "p4-messages",
  parent: "p4-epic",
  title: "Messages page",
  phase: "4",
  area: "web",
  body: "Human steps sent and replies, with a resend button.",
});
add({
  id: "p4-campaign",
  parent: "p4-epic",
  title: "Campaign setup with token-usage labels",
  phase: "4",
  area: "web",
  body: 'Location (Arizona only in v1, other states shown disabled), people, and check frequencies from daily to every 90 days. Every setting shows "Token usage: low / medium / high / very high".',
});
add({
  id: "p4-activity",
  parent: "p4-epic",
  title: "Agent activity page",
  phase: "4",
  area: "web",
  body: "Recent runs, which agent, what it read and did, from the audit log.",
});
add({
  id: "p4-table",
  parent: "p4-epic",
  title: "Listings table (TanStack Table)",
  phase: "4",
  area: "web",
  body: "Sortable, filterable list of every listing per person and broker.",
});
add({
  id: "p4-scheduler",
  parent: "p4-epic",
  title: "In-app scheduler and always-on monitoring",
  phase: "4",
  area: "server",
  body: "Wakes hourly and runs what is due: known-listing re-check (weekly), full catalog sweep (monthly), web discovery (weekly), Google Results About You (daily), new broker watch (weekly), breach watch (daily). Each frequency configurable per person.",
});
add({
  id: "p4-reappear",
  parent: "p4-epic",
  title: "Reappearance alerts",
  phase: "4",
  area: "core",
  body: "A removed listing found again moves to Reappeared, gets a new removal request, and notifies the person.",
});
add({
  id: "p4-install",
  parent: "p4-epic",
  title: "install.sh and install.ps1",
  phase: "4",
  area: "infra",
  body: "Check for Docker, create the key, start the app, open the dashboard. Ask where data should live.",
});
add({
  id: "p4-backup",
  parent: "p4-epic",
  title: "Backup, export and person removal",
  phase: "4",
  area: "core",
  body: "`pd backup` and an Export button write one encrypted archive. `pd person remove` wipes identifiers and evidence.",
});
add({
  id: "p4-docs",
  parent: "p4-epic",
  title: "User docs for v1",
  phase: "4",
  area: "docs",
  body: "Install, first run, adding people, Discord setup, email alias setup, troubleshooting.",
});

/* ------------------------------------------------------------------ */
/* Later                                                               */
/* ------------------------------------------------------------------ */

add({
  id: "later-passphrase",
  title: "Optional passphrase mode for the vault key",
  phase: "later",
  area: "core",
  body: "Lock the key file with a passphrase typed at startup, for people who want no usable key on disk. Off by default, since every restart then waits for a person.",
});
add({
  id: "later-ollama",
  title: "Ollama as a second agent",
  phase: "later",
  area: "agents",
  body: "Local models via Ollama follow the same AGENTS.md loop.",
});
add({
  id: "later-sms",
  title: "Twilio SMS as a second messaging channel",
  phase: "later",
  area: "messaging",
  body: "Paid provider; same reply handling as Discord.",
});
add({
  id: "later-host-agent",
  title: "Option to run the scheduled agent on the host",
  phase: "later",
  area: "agents",
  body: "The container is the default. This adds a host option.",
});
add({
  id: "later-hibp",
  title: "Breach checks with Have I Been Pwned",
  phase: "later",
  area: "core",
  body: "Daily check of each person's emails.",
});
add({
  id: "later-credit",
  title: "Credit freeze guide",
  phase: "later",
  area: "docs",
  body: "A guide in the dashboard for freezing credit at the three bureaus.",
});
add({
  id: "later-report",
  title: "Printable report of requests sent",
  phase: "later",
  area: "web",
  body: "One page per person listing every request, date, and outcome.",
});
add({
  id: "later-discovery",
  title: "Draft catalog entries from web discovery",
  phase: "later",
  area: "catalog",
  body: "A site found outside the catalog gets a draft entry; the agent asks before using it the first time.",
});

/* Other states: tracked, disabled in v1 */
add({
  id: "states-epic",
  title: "State plans beyond Arizona",
  phase: "later",
  area: "jurisdictions",
  labels: ["epic"],
  body: `v1 enables Arizona only. Onboarding asks where each person lives; every other state shows as disabled until its plan is done.

Each state plan should answer:
- Is there a comprehensive privacy law, and does it allow an authorized agent to file for the person?
- Is there a data broker registry to seed the catalog?
- What request wording should agents use (cite the law by name)?
- Any state-run tools (like California's DROP)?`,
});

const states = [
  "Alabama",
  "Alaska",
  "Arkansas",
  "California",
  "Colorado",
  "Connecticut",
  "Delaware",
  "District of Columbia",
  "Florida",
  "Georgia",
  "Hawaii",
  "Idaho",
  "Illinois",
  "Indiana",
  "Iowa",
  "Kansas",
  "Kentucky",
  "Louisiana",
  "Maine",
  "Maryland",
  "Massachusetts",
  "Michigan",
  "Minnesota",
  "Mississippi",
  "Missouri",
  "Montana",
  "Nebraska",
  "Nevada",
  "New Hampshire",
  "New Jersey",
  "New Mexico",
  "New York",
  "North Carolina",
  "North Dakota",
  "Ohio",
  "Oklahoma",
  "Oregon",
  "Pennsylvania",
  "Rhode Island",
  "South Carolina",
  "South Dakota",
  "Tennessee",
  "Texas",
  "Utah",
  "Vermont",
  "Virginia",
  "Washington",
  "West Virginia",
  "Wisconsin",
  "Wyoming",
];

const stateNotes: Record<string, string> = {
  California:
    "California's DROP platform sends one deletion request to every registered broker (launched Jan 2026, brokers processing since Aug 1, 2026). The plan should tell residents to use DROP first and track it as one request. The California broker registry can seed the catalog.",
  Vermont: "Vermont has a data broker registry that can seed the catalog.",
  Oregon: "Oregon has a data broker registry that can seed the catalog.",
  Texas: "Texas has a data broker registry that can seed the catalog.",
};

for (const s of states) {
  add({
    id: `state-${s.toLowerCase().replace(/ /g, "-")}`,
    parent: "states-epic",
    title: `State plan: ${s}`,
    phase: "later",
    area: "jurisdictions",
    labels: ["state plan", "disabled in v1"],
    disabled: true,
    body: `Disabled in v1 (Arizona only). Tracked so ${s} can be switched on later.${stateNotes[s] ? `\n\n${stateNotes[s]}` : ""}

- [ ] Research privacy law and authorized-agent rules
- [ ] Research broker registry
- [ ] Request wording for agents
- [ ] Enable the state in onboarding`,
  });
}

export const plan = items;
