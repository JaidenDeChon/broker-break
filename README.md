# Broker Break

An all-in-one, Docker-based dashboard and agentic toolkit that finds your personal info on data broker and people-search sites, files the opt-outs, and keeps watching. A self-hosted, open-source alternative to DeleteMe and Incogni.

> **Status: early (v1 in progress).** It works end to end for people in every state, but it's new: watch the results and report problems in the issues.

## What it does

- Protect a household from one install, each person with their own profile and consent.
- Let the AI of your choice search data brokers for each person, file opt-outs, click confirmation emails, and re-check on a schedule: Claude, ChatGPT, Gemini, OpenRouter, a model on your own computer (Ollama, LM Studio, vLLM), any OpenAI-compatible API, or your own MCP agent such as Codex. You pick it in the dashboard, and the dashboard says who sees what.
- Hand anything a bot shouldn't do (CAPTCHAs it can't pass in two tries, phone codes, ID uploads) to a person by message, then carry on when they reply.
- Show every listing on a dashboard, with evidence and history, and flag listings that come back.
- Keep all personal data on your own machine, encrypted, never in this repo.

## Install

1. Install [Docker Desktop](https://docs.docker.com/get-docker/) and start it.
2. On this page, click **Code**, then **Download ZIP**, and open the zip.
3. In the folder that appears, double-click **Install Broker Break.command** on a Mac or **Install Broker Break.bat** on Windows. The first time, your computer asks you to allow it: on a Mac, open **System Settings > Privacy & Security** and click **Open Anyway**; on Windows, click **More info**, then **Run anyway**.

The installer checks Docker, asks where to keep the data, creates the vault key and shows its recovery code once (save it in a password manager), starts the app, and opens the dashboard at http://localhost:4321. It also sets up a small helper so that updating is a button in the dashboard (**Settings > Updates**).

From a terminal, the same is `./install.sh` (macOS, Linux) or `.\install.ps1` (Windows PowerShell) in a clone; `./install.sh --update` fetches the newest version and reinstalls. With [Bun](https://bun.sh) or Node.js, `bun run app:install` and `bun run app:update` run the right one on any system (`npm run` works too; put `--` before installer options, as in `npm run app:install -- --yes`).

The [user guide](docs/guide.md) covers adding people, choosing the agent's AI, opt-out email aliases and confirmation emails, Discord messages, a redacted ID, backups and troubleshooting.

**Or use your own agent.** `bin/pd` (or `bin\pd.ps1` on Windows) runs `pd` in the container from your computer. To give Claude Code the job loop as tools: `claude mcp add broker-break -- /path/to/broker-break/bin/pd mcp`. For any other MCP agent, `bin/pd agent mcp-config --compose-file "$PWD/compose.yaml"` prints both tools (job loop and browser) ready to add. Agents follow [`AGENTS.md`](AGENTS.md).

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

Every state and DC is supported. People in other countries get letters to the companies known to hold data there, under their own country's privacy law where it has one. In the 19 states with a consumer privacy law in effect (CA, CO, CT, DE, IA, IN, KY, MD, MN, MT, NE, NH, NJ, OR, RI, TN, TX, UT, VA), and in Nevada for its data broker opt-out law, opt-outs cite the law; Californians also get a step to file the state's DROP request. Everywhere else, opt-outs rest on each site's own policy.

## Credits

Broker research draws on the [Big Ass Data Broker Opt-Out List](https://github.com/yaelwrites/Big-Ass-Data-Broker-Opt-Out-List) (CC BY-NC-SA 4.0). Its text isn't reproduced here; see [`brokers/README.md`](brokers/README.md).

## License

[AGPL-3.0](LICENSE). If you run a modified version as a service, you must share your changes.

## Not legal advice

This project automates requests that most data brokers honor voluntarily. It does not give you legal rights you don't already have, and nothing in it is legal advice.
