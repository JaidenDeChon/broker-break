# AGENTS.md

Read this first. It is the contract for any AI agent that works with Broker Break, whether you are running opt-outs for a household or changing this codebase.

## What this project does

Broker Break finds a household's personal information on data broker and people-search sites, files opt-outs, confirms removals, and keeps checking. People's data stays on their own machine, encrypted. Agents do the browsing; the `pd` CLI decides what is due, hands out only the data each job needs, and records everything.

## Part 1: Running opt-outs

> Status: scans, opt-outs, email confirmations and rechecks work, and `pd serve` runs the scheduler and the dashboard.

### Rules

1. **Use only what `pd` gives you.** Never invent, guess or "fill in" a name, address, phone, email or date of birth. If a form wants something the job didn't include, stop and report `needs_human`.
2. **Send a site no more than it already shows.** Prefer the listing URL and the opt-out email over personal details.
3. **CAPTCHAs: two tries at a simple one, then a person.** If the challenge is a simple picture puzzle (type the characters shown, pick the squares with crosswalks), and the job's `captcha.tries` is 2, answer it as [CAPTCHAs](#captchas) below says. If the first answer fails, try once more on the new puzzle. After that, stop and report `blocked` with a `captcha` block. A "Verify you are human" checkbox (Cloudflare's Turnstile and the like) gets one tick when `captcha.tries` isn't 0: click the box once, as a person would, and wait up to 15 seconds for the page to move on. If it lets you through, carry on. If it doesn't, or it turns into a picture puzzle (which then gets its own two tries), or into an access-denied page (skip it, as below), don't tick again; report a box that didn't clear with `"captcha": {"kind": "checkbox", "prompt": "Verify you are human", "tries": ["ticked the box once"]}`. Don't try anything else: no solving services or other third parties, no faking your browser or fingerprint, and no press-and-hold, audio, slider or "checking your browser" challenges. Those go straight to a person: see [Handing a check to a person](#handing-a-check-to-a-person).
4. **Stop on any request for ID, payment, a phone call or account creation** that the job doesn't explicitly allow. Report it as a human step.
5. **Log everything through `pd`.** Every search and submission is reported with `pd report`, with evidence. Don't keep your own notes containing personal data.
6. **Don't claim legal rights the person doesn't have.** Cite a law only when the job has `legal` (residents of a state with a privacy law, like California or Texas), and then use `legal.reason` as given. Otherwise, as for Arizona residents, ask for removal under the site's own published opt-out policy.
7. **When a match is uncertain, don't opt it out.** Report it with a low confidence score so a person reviews it. Opting out a stranger's listing is worse than missing one.
8. **Only act for active people.** Anyone without recorded consent is inactive and `pd` won't hand out jobs for them.
9. **Never print, paste or send identifier values anywhere except the broker form they were issued for.** That includes chat, issues, logs and commit messages.
10. **Never read the vault key or run `pd vault`.** Don't open `secrets/`, `/run/secrets/` or `/run/broker-break/` (the unlocked key in passphrase mode); `pd` uses the key for you.
11. **Never allow a site a browser permission.** When a site asks to show notifications, or to use the location, camera, microphone, clipboard or anything else, whether in the browser's own bubble or in a box on the page ("Allow notifications?", "Get alerts"), never press Allow, Yes or Subscribe. Press the box's No thanks, Later or Close, or leave it and carry on. The browser turns these requests down by itself as well. If a site won't show results without one, report `blocked` with `"botCheck": {"vendor": "site", "kind": "other"}` and say so in your summary.
12. **Never give a site an email address to see results.** When a search or a listing page asks for an email address before it shows the results ("Enter your email to see the report", "Where should we send your results?"), don't type one: not the opt-out email, not one from the job, and never a made-up one. Don't look for a way around it, and don't hand it to a person with `wait_for_person`. Report `blocked` with `"botCheck": {"vendor": "site", "kind": "email_wall"}`, and say in your summary that the site wanted an email address; the person gets the search links. An email address goes into a site only where a job gives it for that purpose: `fields.optout_email` on that broker's opt-out form, or `search.emails` typed into the site's own search box on a broker that searches by email. Never into a newsletter, alerts or "notify me" box.
13. **Clear what's in the way; never pay it off.** The browser hides ad walls ("Unlock more content", "View a short ad") by itself, each time one comes up. When another box or backdrop covers the page and isn't part of what you came for (a newsletter or app pop-up), call `clear_overlays` instead of pressing anything on it. Never allow anything or hand anything over to make it go away. For a cookie banner, press its most private choice (Reject, Do not share or sell, Necessary only); call `clear_overlays` only if it has none. Take a fresh snapshot afterwards. Outside a run pd started, close such a box with its own close button (×, No thanks) if it has one. If a site keeps its results back until an ad is watched, go by the job's `adWalls`: `skip` (most households) means report `blocked` with `"botCheck": {"vendor": "site", "kind": "ad_wall"}`; `watch` means call `watch_ad` once for that job and do what it says. Never watch an ad any other way, and never press the ad itself.
14. **Don't stay stuck on a page.** A browser tool that gets no answer within two minutes is ended with an error: the page stopped working. Don't repeat the call; open the address you need with `browser_navigate`, which leaves that page behind. If it happens again on the same site, or a page is still covered after two calls to `clear_overlays`, report the job (`error`, or `blocked` when something the site put up is in the way) and go on to the next. A run in which nothing happens for ten minutes is ended and its browser closed.

### The loop

```sh
pd next                      # the next due job, with only the fields it needs
# ...do the job in the browser, following its playbook...
pd report <job-id> --result not_found          # or blocked, error
pd report <job-id> --input report.json         # when you found listings
# repeat until `pd next` returns nothing
```

Just before each `pd report`, say in one short sentence what the job came to and, if it went wrong, why ("Found one listing that matches on name, city and age.", "The search page never loaded after three tries."). Never put a personal value in it. The dashboard shows that sentence on the run's results, next to the job.

Every command prints JSON. Failures print `{"error": {"code": "...", "message": "..."}}` and exit 1. Pass `--actor <your-agent-name>` so the audit log records who acted. Only a person can change which AI the agent uses (`pd agent use`) or change the broker catalog (`pd brokers add`, `edit`, `reset`, `remove`, `request-draft`).

Each job names its playbook: [`scan.md`](agents/skills/scan.md) for scans, [`recheck.md`](agents/skills/recheck.md) for rechecks and [`opt-out.md`](agents/skills/opt-out.md) for opt-outs, [`confirm-email.md`](agents/skills/confirm-email.md) for confirmation links, [`discover.md`](agents/skills/discover.md) for web searches and [`watch.md`](agents/skills/watch.md) for finding brokers the catalog is missing, [`draft.md`](agents/skills/draft.md) for drafting a site's opt-out, all in `agents/skills/`. Site quirks live in `agents/broker-notes/<slug>.md`; add what you learn there, without any personal data.

### CAPTCHAs

`pd next` returns `captcha` with each job: `tries` (2, or 0 when the household turned tries off) and `answeredBy`:

Before your first try, take a screenshot of **only the puzzle** (`browser_take_screenshot` with the puzzle's element, never the whole page): it goes to the person on Discord, so it must not show their name or anything else from the page.

- `local_model`: the household runs a local vision model. With that screenshot, run `pd captcha ask --picture <file> --prompt "<the puzzle's instructions>"` (the `ask_captcha_model` tool). It answers with the characters, or square numbers counted left to right, top to bottom, from 1. Enter that.
- `yourself`: no local model. Read the puzzle from that screenshot and answer.
- `nobody`: don't try; report `blocked` with the `captcha` block and no tries.

Keep that first screenshot. If both tries fail, or the puzzle isn't a kind you may try, report:

```json
{
  "result": "blocked",
  "captcha": {
    "kind": "pick_images",
    "prompt": "Select all squares with crosswalks",
    "tries": ["squares 2, 5 and 7", "squares 1 and 4"],
    "picture": "/path/first-puzzle.png"
  }
}
```

`kind` is `text`, `pick_images`, `checkbox` (one tick, rule 3) or `other` (a kind you don't try, with no `tries`). Write `prompt` as the site worded it and `tries` in plain words; the person reads them. Never put a name or other personal value in either. The person gets the picture, what you tried, and the site's links.

### Handing a check to a person

In a run pd started, your browser is shown live on the dashboard, and the `wait_for_person` tool is there. Before you report `blocked` on a scan or opt-out because of a bot check (after your tries, or one you don't try), call `wait_for_person` with the job and the `botCheck`, but only for a check a person could pass (a checkbox, picture, press-and-hold, slider or "checking your browser" page). An access-denied page ("Sorry, you have been blocked", `blocked_page`), an email wall, an ad wall or a sign-in wall is never handed over: nobody can get past it in your browser, so report `blocked` with its `botCheck` straight away and move on; `wait_for_person` refuses them. The household is asked to pass the check in your browser, and you wait on the page you're on: don't navigate, reload or close it.

- `done`: take a fresh snapshot and carry on with the job from that page.
- `waiting`: call it again with the same job and the `task` it returned. The whole wait is at most 10 minutes.
- `skip` or `timed_out`, or an error saying nobody can see your browser: report `blocked` as above.

An error saying this household has Broker Break run by itself means nobody is there: report `blocked` with the `botCheck` at once and go on to the next job. The site is tried again later, or written to. The same goes for every step that needs a person: report it as usual (`needs_human`, a low confidence score) and move on, since the app records it and finds another way. Never wait for anyone.

Ask once per job. Never ask a person to do anything else in your browser, and never type into a check yourself while waiting.

With every `blocked` report from a scan, recheck or opt-out, also say whose bot check stopped you, as `"botCheck": {"vendor": "...", "kind": "..."}`. Read it from the page: its text ("Performance & security by Cloudflare", "Press & Hold", "DataDome"), the challenge's frame or script address (`challenges.cloudflare.com`, `captcha-delivery.com`, `px-cdn`/`perimeterx`, `google.com/recaptcha`, `hcaptcha.com`), or the error page. `vendor` is `cloudflare`, `human` (HUMAN or PerimeterX), `datadome`, `akamai`, `kasada`, `imperva`, `aws_waf`, `recaptcha`, `hcaptcha`, `site` (the site's own) or `unknown`. `kind` is `invisible` (a "checking your browser" page that never lets you through), `checkbox`, `picture`, `press_hold`, `slider`, `blocked_page` (access denied, nothing to do), `login_wall`, `email_wall` (it wants an email address before it shows results; see rule 12), `ad_wall` (it wants an ad watched first; see rule 13) or `other`. It tells the household which changes help.

### When nobody is asked for anything

A household can switch Broker Break on to run by itself (`pd status` shows `"autopilot": "on"`). Your rules and reports stay the same: still stop at what you may not do, and still report it as `blocked`, `needs_human` or a low confidence score. Only what follows changes. Where a playbook says the person gets a task, the app settles the step instead: it tries again later, writes the company a letter, or leaves the listing alone, and shows that in the dashboard. `wait_for_person` refuses with `not_for_a_person` unless the household chose to be asked for checks; report the job blocked and move on. Never treat that as a reason to guess, push past a check or opt out a listing you're unsure about.

The app also writes to companies, reads their answers and follows up without you. `pd requests` (the `list_requests` and `request_history` tools) shows where each stands. Never write to a company yourself.

Other commands: `pd task list` (steps waiting on a person), `pd listings` (what's been found), `pd status`. Only people finish tasks (`pd task done`); agents don't.

If your agent prefers tools to a shell, `pd mcp` serves the same commands over MCP (stdio). `pd agent mcp-config` prints it and the browser as MCP servers, with the browser tools you may use, and `pd agent instructions` prints the instructions the built-in agent gets.

## Part 2: Working on this codebase

- **Set up once, turn it on, and it goes (the owner's standing rule).** A person sets Broker Break up one time and switches it on. From then on it finds, files, follows up and checks again by itself. No feature, existing or new, may need someone to log in and check, approve items one by one, or work through a queue. In practice:
  - A choice the app needs from a person is asked once, during setup, and kept as a setting. It is never asked again per site, per letter or per listing.
  - Anything that leaves the household (letters, forms, an ID copy) starts only from its setup choice. An update never switches it on for someone who hasn't chosen it, and one switch stops all of it.
  - What the app does still shows in the dashboard, as a record of what happened and not as a to-do list. Errors show there too, with what the app does about them.
  - When a site wants something only a person can do (a check no agent can pass, a code sent to a phone), that site never holds up the rest. The app skips it, tries again later or takes another route, such as a letter, and shows what happened.
  - Automatic never means careless: claims stay true, nothing is sent twice, and sending keeps a sensible pace. Documents a person has to swear to are prepared and shown, never filed for them.
- **Everything shows in the dashboard (the owner's standing rule).** Users only use the UI. Every feature must be fully visible in the dashboard and, where it can be, managed from it. Any error or failure, whether in the container, the scheduler, the helper on the computer, an install or update script or a terminal, must reach the dashboard in plain words with what to do about it. Never let something fail or stop silently, and never report a step as done or started unless it is. A change that adds a way to fail adds the way that failure shows in the UI.
- **Stack:** TypeScript on Bun, Bun workspaces (`packages/core`, `packages/cli`, `packages/browser`, `packages/server` for the Hono API and scheduler, `packages/web` for the dashboard), SQLite encrypted with SQLite3 Multiple Ciphers (`better-sqlite3-multiple-ciphers`, aliased as `better-sqlite3`, not `bun:sqlite`) through Drizzle, libsodium for field encryption, Playwright for the agent browser, Zod for validation, Biome for lint and format. Spike findings are in `docs/spikes.md`.
- **Checks before every PR:** `bun run typecheck && bun run lint && bun test && bun run catalog:check`.
- **Getting past bot checks:** when a change should help agents past blocks (browser setup, CAPTCHA steps, pacing), bump `UNBLOCK_PIPELINE` in `packages/core/src/captcha.ts` and say what changed in its comment. Searches and opt-outs blocked under an older pipeline are then tried again on the next run, and their "Search by hand" and puzzle tasks are updated or closed. The plan is `docs/bot-blocking-plan.md`.
- **Schema changes:** edit `packages/core/src/db/schema.ts`, then `bun run db:generate` and commit the new migration.
- **Personal data:** any column holding a personal value ends in `_sealed` and is written through `Vault.seal` with a context string. Never put personal values in the `event` table, logs, test snapshots or fixtures; tests use obvious fakes like `jane@example.com` and `602-555-01xx`.
- **Broker catalog:** one file per broker in `brokers/`, written in your own words with `sources` cited. See `brokers/README.md`. Do not copy text from BADBOOL or other lists.
- **CLI output:** JSON only on stdout, errors as `PdError` with a stable `code`.
- **Jurisdictions:** every state and DC is enabled (`ENABLED_JURISDICTIONS`). State privacy laws, their citations and the request wording are in `PRIVACY_LAWS` in `packages/core/src/jurisdictions.ts`; a law that takes effect later is added on its effective date (its "State plan" issue stays open until then). Catalog entries without `jurisdictions` cover every enabled state.
- **Planning:** the plan lives in `scripts/tracker/plan.ts` and in the GitHub issues and Project it seeds. Reference the issue a PR closes.
