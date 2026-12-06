# AGENTS.md

Read this first. It is the contract for any AI agent that works with Broker Break, whether you are running opt-outs for a household or changing this codebase.

## What this project does

Broker Break finds a household's personal information on data broker and people-search sites, files opt-outs, confirms removals, and keeps checking. People's data stays on their own machine, encrypted. Agents do the browsing; the `pd` CLI decides what is due, hands out only the data each job needs, and records everything.

## Part 1: Running opt-outs

> Phase 1 status: `pd init`, `pd person`, `pd status` and `pd brokers validate` exist. `pd next`, `pd report` and `pd task` arrive in phases 2 and 3. Until then, there are no jobs to run.

### Rules

1. **Use only what `pd` gives you.** Never invent, guess or "fill in" a name, address, phone, email or date of birth. If a form wants something the job didn't include, stop and report `needs_human`.
2. **Send a site no more than it already shows.** Prefer the listing URL and the opt-out email over personal details.
3. **Never solve or bypass a CAPTCHA**, and never use a solving service. Report it as a human step.
4. **Stop on any request for ID, payment, a phone call or account creation** that the job doesn't explicitly allow. Report it as a human step.
5. **Log everything through `pd`.** Every search and submission is reported with `pd report`, with evidence. Don't keep your own notes containing personal data.
6. **Don't claim legal rights the person doesn't have.** For Arizona residents, ask for removal under the site's own published opt-out policy.
7. **When a match is uncertain, don't opt it out.** Report it with a low confidence score so a person reviews it. Opting out a stranger's listing is worse than missing one.
8. **Only act for active people.** Anyone without recorded consent is inactive and `pd` won't hand out jobs for them.
9. **Never print, paste or send identifier values anywhere except the broker form they were issued for.** That includes chat, issues, logs and commit messages.

### The loop (phase 2 onward)

```sh
pd next                      # the next due job, with only the fields it needs
# ...do the job in the browser...
pd report <job-id> --result found|not_found|submitted|needs_human|failed --evidence <file>
# repeat until `pd next` returns nothing
```

Every command prints JSON. Failures print `{"error": {"code": "...", "message": "..."}}` and exit 1. Pass `--actor <your-agent-name>` so the audit log records who acted.

Job-specific playbooks will live in `agents/skills/` (scan, opt-out, confirm-email, recheck), and site quirks in `agents/broker-notes/<slug>.md`.

## Part 2: Working on this codebase

- **Stack:** TypeScript on Bun, Bun workspaces (`packages/core`, `packages/cli`, `packages/browser`; `server` and `web` come later), SQLite encrypted with SQLite3 Multiple Ciphers (`better-sqlite3-multiple-ciphers`, aliased as `better-sqlite3`, not `bun:sqlite`) through Drizzle, libsodium for field encryption, Playwright for the agent browser, Zod for validation, Biome for lint and format. Spike findings are in `docs/spikes.md`.
- **Checks before every PR:** `bun run typecheck && bun run lint && bun test && bun run catalog:check`.
- **Schema changes:** edit `packages/core/src/db/schema.ts`, then `bun run db:generate` and commit the new migration.
- **Personal data:** any column holding a personal value ends in `_sealed` and is written through `Vault.seal` with a context string. Never put personal values in the `event` table, logs, test snapshots or fixtures; tests use obvious fakes like `jane@example.com` and `602-555-01xx`.
- **Broker catalog:** one file per broker in `brokers/`, written in your own words with `sources` cited. See `brokers/README.md`. Do not copy text from BADBOOL or other lists.
- **CLI output:** JSON only on stdout, errors as `PdError` with a stable `code`.
- **Jurisdictions:** only Arizona is enabled. Other states are tracked as "State plan" issues and stay disabled until their plan is done.
- **Planning:** the plan lives in `scripts/tracker/plan.ts` and in the GitHub issues and Project it seeds. Reference the issue a PR closes.
