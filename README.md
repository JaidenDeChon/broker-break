# Broker Break

An all-in-one, Docker-based dashboard and agentic toolkit that finds your personal info on data broker and people-search sites, files the opt-outs, and keeps watching. A self-hosted, open-source alternative to DeleteMe and Incogni.

> **Status: early development (phase 3 of 4).** Nothing here is ready to protect anyone yet. Follow progress in the issues and milestones.

## What it will do

- Protect a household from one install, each person with their own profile and consent.
- Let an AI agent you already use (Claude Code first, Ollama later) search data brokers for each person, file opt-outs, click confirmation emails, and re-check on a schedule.
- Hand anything a bot shouldn't do (CAPTCHAs, phone codes, ID uploads) to a person by message, then carry on when they reply.
- Show every listing on a dashboard, with evidence and history, and flag listings that come back.
- Keep all personal data on your own machine, encrypted, never in this repo.

## Try it

People are stored encrypted, an agent can search the broker catalog for them, file opt-outs, click confirmation emails and recheck that listings are gone. Steps that need you can come to Discord or wait on the dashboard, and the app checks for due work on its own.

**With Docker** (the supported way):

```sh
git clone https://github.com/JaidenDeChon/broker-break.git && cd broker-break
docker compose build
mkdir -p secrets && touch secrets/claude_token secrets/discord_token
docker run --rm --user "$(id -u):$(id -g)" -v "$PWD/secrets:/keys" broker-break:local pd keygen --out /keys/vault.key
docker compose up -d
docker compose exec app pd init
docker compose exec app pd person add --name "Jane" --state AZ --consent \
  --legal-name "Jane Q Doe" --city "Tempe, AZ" --past-city "Mesa, AZ" --dob 1990-06-15
docker compose exec app pd person edit <id> --optout-email jane.optout@example.com
docker compose exec app pd status
```

The app checks for due work every hour on its own (`pd serve`, the container's main process). Open the dashboard at http://localhost:4321; it's reachable from this computer only. The first visit shows a short notice and asks you to choose a dashboard password.

`keygen` prints a recovery code once. Save it in a password manager: without it or `secrets/vault.key`, the data can't be recovered. The install scripts in phase 4 will do all of this in one step.

Opt-out forms get the opt-out email, not the person's own address, wherever the form allows it: make one alias per person. It should accept plus-addresses (`name+tag@...`), because sites that allow one opt-out per address get a `+tag` version for each extra listing.

**Let the built-in agent search.** Run `claude setup-token` on your computer, paste the token into `secrets/claude_token`, restart (`docker compose up -d`), then:

```sh
docker compose exec app pd agent run --max-jobs 5
docker compose exec app pd listings      # what it found
docker compose exec app pd task list     # anything that needs you
docker compose exec app pd task done <task-id> --decision match   # or not_match, yes, no, done, skip, removed, still_listed
```

**Confirmation emails.** Many sites email a link to click. To have them clicked for you, give Broker Break the opt-out inbox's IMAP login (an app password, not your main one). It reads only that inbox, trusts only emails signed (DKIM) by the broker's own domain, and keeps only the link. `pd agent run` and the Discord bot check it; `pd mail check` checks it by hand:

```sh
docker compose exec -T app pd person mailbox set <id> --host imap.fastmail.com --user jane.optout@example.com --password-file - < app-password.txt
```

**Discord.** Create a bot in the Discord developer portal and turn on its Message Content intent. Invite it to a private channel with View Channel, Send Messages, Read Message History and Add Reactions, and save its token to `secrets/discord_token`. Then run `docker compose exec app pd discord setup --channel <channel-id> --user <your-user-id>` and start the bot with `docker compose --profile discord up -d`. Each task arrives as a message. Reply to it with an answer like "done", "skip", "yes", "no", "match" or "not match". Only replies from the user ids you list count. Messages include the person's display name, the site and what's needed, never their details. Removing a person deletes the stored copies, but not the posts already in Discord. The bot also checks opt-out inboxes every 10 minutes.

Some sites only remove a listing after a phone call, a letter or a photo ID. Those become tasks for you instead of failures. A site that asks for ID gets your redacted ID (`pd person id set <id> --file redacted.png`) only after you answer yes, unless you turn on `optout.send_id_without_asking`.

The agent gets two tools and nothing else: the job loop and a headless browser. It never sees more than one broker's search fields at a time.

**Or use your own agent.** `bin/pd` (or `bin\pd.ps1` on Windows) runs `pd` in the container from your computer. To give Claude Code the job loop as tools: `claude mcp add broker-break -- /path/to/broker-break/bin/pd mcp`. Agents follow [`AGENTS.md`](AGENTS.md).

**Backups.** `docker compose exec app pd backup --out /data/backups/today.bbbackup` writes one encrypted file with everything. It needs the same key (or the recovery code) to restore: `pd restore <file>` into an empty data folder. That file is inside the Docker volume, so copy it somewhere else to make it a real backup: `docker compose cp app:/data/backups/today.bbbackup .` (the dashboard's backup button downloads one directly). Backup files are only readable by their owner.

**Data location.** Data lives in a Docker volume by default. To keep it in a folder instead, put `BROKER_BREAK_DATA=/path/to/folder` in a `.env` file next to `compose.yaml`. On macOS and Windows a volume is faster and more reliable.

**For development** (needs [Bun](https://bun.sh)):

```sh
bun install
bun run pd init          # key in ./secrets, data in ./.pd-data (both git-ignored)
bun run pd person add --name "Jane" --state AZ --consent --legal-name "Jane Doe" --city "Tempe, AZ"
bun run pd next          # the next scan job, as an agent would see it
bun test
bun run pd serve         # the API and scheduler on :4321
bun run web:dev          # the dashboard with hot reload on :5173, using that API
```

## How it's built

| Piece                                                                          | Where                                      |
| ------------------------------------------------------------------------------ | ------------------------------------------ |
| Core library: vault, data model, people, catalog schema                        | `packages/core`                            |
| `pd` CLI (JSON in, JSON out)                                                   | `packages/cli`                             |
| Agent browser (Playwright, Chromium)                                           | `packages/browser`                         |
| Dashboard API and scheduler (Hono)                                             | `packages/server`                          |
| Dashboard pages (React, Vite, shadcn/ui-style components, TanStack)            | `packages/web`                             |
| Broker catalog, one YAML file per site                                         | `brokers/`                                 |
| Agent contract and playbooks                                                   | [`AGENTS.md`](AGENTS.md), `agents/skills/` |
| Host wrapper for agents on your computer                                       | `bin/pd`, `bin/pd.ps1`                     |
| Roadmap as data, and the script that seeds GitHub issues and the Project board | `scripts/tracker/`                         |

TypeScript on Bun, an encrypted SQLite file (SQLite3 Multiple Ciphers) through Drizzle, libsodium, Playwright, Zod, Docker. The dashboard uses React, Tailwind with shadcn/ui-style components, TanStack Router, Query and Table, and Recharts, with six themes that meet WCAG AA (AAA for the high-contrast pair).

## Roadmap

1. **Foundations**: repo, Docker image, CI, encrypted vault, data model, `pd` CLI, AGENTS.md.
2. **Find exposures**: broker catalog, `pd next` and `pd report`, scan playbook.
3. **Remove**: opt-out playbooks, email confirmations, Discord messages for human steps, evidence.
4. **Dashboard and monitoring**: dashboard, scheduled rechecks, reappearance alerts, install scripts.

Only Arizona is enabled in v1. Every other state is tracked as a disabled "State plan" issue.

## Credits

Broker research draws on the [Big Ass Data Broker Opt-Out List](https://github.com/yaelwrites/Big-Ass-Data-Broker-Opt-Out-List) (CC BY-NC-SA 4.0). Its text isn't reproduced here; see [`brokers/README.md`](brokers/README.md).

## License

[AGPL-3.0](LICENSE). If you run a modified version as a service, you must share your changes.

## Not legal advice

This project automates requests that most data brokers honor voluntarily. It does not give you legal rights you don't already have, and nothing in it is legal advice.
