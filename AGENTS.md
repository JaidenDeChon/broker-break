# AGENTS.md

Read this first. It is the contract for any AI agent that works with Broker Break, whether you are running opt-outs for a household or changing this codebase.

## What this project does

Broker Break finds a household's personal information on data broker and people-search sites, files opt-outs, confirms removals, and keeps checking. People's data stays on their own machine, encrypted. Agents do the browsing; the `pd` CLI decides what is due, hands out only the data each job needs, and records everything.

## Part 1: Running opt-outs

> Status: scans, opt-outs, email confirmations and rechecks work, and `pd serve` runs the scheduler and the dashboard.

### Rules

1. **Use only what `pd` gives you.** Never invent, guess or "fill in" a name, address, phone, email or date of birth. If a form wants something the job didn't include, stop and report `needs_human`.
2. **Send a site no more than it already shows.** Prefer the listing URL and the opt-out email over personal details.
3. **CAPTCHAs: two tries at a simple one, then a person.** If the challenge is a simple picture puzzle (type the characters shown, pick the squares with crosswalks), you may answer it yourself, using only what you see on the page. If the first answer fails, try once more on the new puzzle. After that, stop and report `blocked`. Don't try anything else: no solving services or other third parties, no faking your browser or fingerprint, and no press-and-hold, audio, slider or "checking your browser" challenges. Those go straight to a person.
4. **Stop on any request for ID, payment, a phone call or account creation** that the job doesn't explicitly allow. Report it as a human step.
5. **Log everything through `pd`.** Every search and submission is reported with `pd report`, with evidence. Don't keep your own notes containing personal data.
6. **Don't claim legal rights the person doesn't have.** Cite a law only when the job has `legal` (residents of a state with a privacy law, like California or Texas), and then use `legal.reason` as given. Otherwise, as for Arizona residents, ask for removal under the site's own published opt-out policy.
7. **When a match is uncertain, don't opt it out.** Report it with a low confidence score so a person reviews it. Opting out a stranger's listing is worse than missing one.
8. **Only act for active people.** Anyone without recorded consent is inactive and `pd` won't hand out jobs for them.
9. **Never print, paste or send identifier values anywhere except the broker form they were issued for.** That includes chat, issues, logs and commit messages.
10. **Never read the vault key or run `pd vault`.** Don't open `secrets/`, `/run/secrets/` or `/run/broker-break/` (the unlocked key in passphrase mode); `pd` uses the key for you.

### The loop

```sh
pd next                      # the next due job, with only the fields it needs
# ...do the job in the browser, following its playbook...
pd report <job-id> --result not_found          # or blocked, error
pd report <job-id> --input report.json         # when you found listings
# repeat until `pd next` returns nothing
```

Every command prints JSON. Failures print `{"error": {"code": "...", "message": "..."}}` and exit 1. Pass `--actor <your-agent-name>` so the audit log records who acted. Only a person can change which AI the agent uses (`pd agent use`).

Each job names its playbook: [`scan.md`](agents/skills/scan.md) for scans, [`recheck.md`](agents/skills/recheck.md) for rechecks and [`opt-out.md`](agents/skills/opt-out.md) for opt-outs, [`confirm-email.md`](agents/skills/confirm-email.md) for confirmation links, [`discover.md`](agents/skills/discover.md) for web searches and [`watch.md`](agents/skills/watch.md) for finding brokers the catalog is missing, [`draft.md`](agents/skills/draft.md) for drafting a site's opt-out, all in `agents/skills/`. Site quirks live in `agents/broker-notes/<slug>.md`; add what you learn there, without any personal data.

Other commands: `pd task list` (steps waiting on a person), `pd listings` (what's been found), `pd status`. Only people finish tasks (`pd task done`); agents don't.

If your agent prefers tools to a shell, `pd mcp` serves the same commands over MCP (stdio). `pd agent mcp-config` prints it and the browser as MCP servers, with the browser tools you may use, and `pd agent instructions` prints the instructions the built-in agent gets.

## Part 2: Working on this codebase

- **Stack:** TypeScript on Bun, Bun workspaces (`packages/core`, `packages/cli`, `packages/browser`, `packages/server` for the Hono API and scheduler, `packages/web` for the dashboard), SQLite encrypted with SQLite3 Multiple Ciphers (`better-sqlite3-multiple-ciphers`, aliased as `better-sqlite3`, not `bun:sqlite`) through Drizzle, libsodium for field encryption, Playwright for the agent browser, Zod for validation, Biome for lint and format. Spike findings are in `docs/spikes.md`.
- **Checks before every PR:** `bun run typecheck && bun run lint && bun test && bun run catalog:check`.
- **Schema changes:** edit `packages/core/src/db/schema.ts`, then `bun run db:generate` and commit the new migration.
- **Personal data:** any column holding a personal value ends in `_sealed` and is written through `Vault.seal` with a context string. Never put personal values in the `event` table, logs, test snapshots or fixtures; tests use obvious fakes like `jane@example.com` and `602-555-01xx`.
- **Broker catalog:** one file per broker in `brokers/`, written in your own words with `sources` cited. See `brokers/README.md`. Do not copy text from BADBOOL or other lists.
- **CLI output:** JSON only on stdout, errors as `PdError` with a stable `code`.
- **Jurisdictions:** every state and DC is enabled (`ENABLED_JURISDICTIONS`). State privacy laws, their citations and the request wording are in `PRIVACY_LAWS` in `packages/core/src/jurisdictions.ts`; a law that takes effect later is added on its effective date (its "State plan" issue stays open until then). Catalog entries without `jurisdictions` cover every enabled state.
- **Planning:** the plan lives in `scripts/tracker/plan.ts` and in the GitHub issues and Project it seeds. Reference the issue a PR closes.
