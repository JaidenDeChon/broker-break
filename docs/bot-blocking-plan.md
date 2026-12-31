# Contingency plan: getting past bot blocking

Status: steps 1 to 3, 5, 6 and 10 built (see [What's built](#whats-built)); 4 still a plan. Written Dec 7 2026 after a run on a real install where 19 people-search sites (Spokeo, Whitepages, FastPeopleSearch, BeenVerified, Radaris and others) blocked the agent's browser, so every scan ended `blocked` and became a "Search by hand" card (PR 168).

## What's built

- **Dec 7 2026 (pipeline 1):** option 10, two tries at simple picture CAPTCHAs and the handoff with the puzzle's picture.
- **Dec 8 2026 (pipeline 2):** research found the tries couldn't work on their own: reCAPTCHA and its peers judge the browser (cookies, history, automation signals) more than the answer, and the headless shell gave itself away on every page (`HeadlessChrome` in its user agent, `navigator.webdriver` true, no plugins). Built:
  - **Option 2.** Full Chromium, headed on a virtual screen (Xvfb) in the container, headed on a real screen elsewhere; launched without `--enable-automation` and with `AutomationControlled` off, so `navigator.webdriver` is false as in a person's browser; more fonts. `packages/browser/src/serve.ts`, `Dockerfile`. The container still has a software GPU (SwiftShader), which option 6 fixes.
  - **Option 3.** One saved profile in the data folder (`browser-profile`), so clearance cookies carry over. One profile for the household rather than one per broker: a run is one browser across many sites. A run holds its lock for as long as it runs; a run that finds it held uses a throwaway profile. History, autofill, passwords and session restore are off, and before and after each run the profile is pruned to cookies, site storage and settings, since the rest (session files, favicons, caches) can hold search addresses with the person's name (`packages/core/src/browser-profile.ts`). Cookies and site storage are not encrypted by the vault. Clear them in Settings > CAPTCHAs or with `pd browser forget`.
  - **Pacing.** A site the agent was sent to in the last 15 minutes isn't sent again yet (`pace` in `nextJob`, used by `pd next` and the MCP server), so a household's searches don't reach one site back to back; the rest wait for a later call or run.
  - **Option 1.** Blocked reports carry `botCheck` (vendor and kind), kept on each attempt, shown on the card's first step, and summed up per site by `pd browser blocks`.
  - **Option 5, in the dashboard.** The agent's browser streams live into the dashboard: on a running run's page ("The agent's browser") and from a blocked card ("Open in the agent's browser", which opens the saved profile at the site for the person, one at a time, never while a run holds it, closed after 10 minutes unwatched). Clicks, scrolling and typing in the pane go to the page, so a person passes a check once and the cookie stays for later runs. Each browser listens for DevTools on a local port and registers in `live-browsers` in the data folder; the server streams a screencast over server-sent events and sends input back (`packages/browser/src/live.ts`, `person.ts`). Only people can watch or type, and each watch is audited. The agent can also hand a check over and wait (`wait_for_person`, `packages/core/src/handoff.ts`): a "The agent is waiting for you" task goes out on every channel and shows on the run's page with its browser, the person passes the check there and answers done, and the agent carries on from the same page; after 10 minutes without an answer it reports the job blocked as before. Closing a browser opened from a search card retries that site on the next run, started right away when the agent runs on its own, and "Add this page to the listings" puts the page showing into the card's listing addresses. Still to do: a direct link to the pane in Discord and text messages (pd doesn't know the dashboard's address), and following a second tab. The DevTools port is local to the machine (in Docker, to the container), so anything running there can read the profile's cookies while a browser is open.
- **Dec 18 2026:** option 6, behind **Settings > The agent's browser > Use Chrome on my computer** (off by default). When a run starts, it asks the helper (version 4) for a `browser` job with a DevTools port and a time limit; the helper runs `scripts/host-browser.sh` (`.ps1` on Windows), which opens Google Chrome with its own profile (`~/Library/Application Support/Broker Break/Host browser`, `%LOCALAPPDATA%\Broker Break\Host browser`), never the person's everyday one, and prunes it to cookies, site storage and settings before and after, as option 3 does in the container. The run finds Chrome at `host.docker.internal` (looked up to an IP first, since Chrome only answers DevTools requests addressed to an IP or `localhost`) and gives that address to the Playwright MCP server as `cdpEndpoint` (`packages/cli/src/host-browser.ts`, `packages/browser/src/host.ts`). The run closes Chrome when it ends; if it can't, it ends the helper's job, and the helper closes Chrome on its next report; failing all that, Chrome closes at the time limit. If the helper is off, busy, old or on Linux, or Chrome doesn't answer within a minute, the run notes why in its log and uses the browser in the container. Turning it on searches blocked sites again on the next run (no `UNBLOCK_PIPELINE` bump, since it only helps households that turn it on). Not covered yet: "Open in the agent's browser" from a card still opens the container's browser, and "Run the agent on my computer" runs keep the container's browser, since the helper's one job slot is taken by Claude Code then. Works with Docker Desktop on a Mac or Windows PC, which forwards `host.docker.internal` to the computer's own loopback where Chrome listens; Docker Engine on Linux can't reach it there. While Chrome is open, anything running on the computer can use its DevTools port, as with the container's browser inside Docker.
- **Dec 29 2026:** the agent's browser is kept off the home network by a gate it does everything through, an HTTP proxy inside the app (`packages/browser/src/home-network.ts`). Sites still see the browser's own TLS and HTTP/2, since the gate only passes those along; it never opens them. HTTP/3 isn't used behind a proxy, as on many office networks. Chrome on the person's computer uses the same gate, in the container, through a port that `compose.yaml` publishes on that computer alone; on Docker Desktop its traffic still leaves from that computer.
- **Dec 31 2026 (pipeline 4):** ad walls ("Unlock more content / View a short ad") no longer wait for the agent to notice them. Every tab looks once a second for a box over the middle of the page that asks for an ad, and hides it and its backdrop, as often as the site puts it back (`packages/browser/src/hide-walls.cjs`, `overlays.cjs`). A form or a bot check is never hidden. A site that keeps its results back until an ad is watched is reported as `ad_wall`; with **Settings > The agent's browser > Watch an ad when a site insists** on (off by default), the agent watches one ad per job instead (`watch_ad`).
- **Dec 31 2026:** no browser stays open on a run that got stuck. Before, a page that stopped answering held the agent's next step for as long as the run could last, an hour, with Chrome's window sitting on it; and a run whose AI ignored the request to stop never ended. The limits are together in `packages/core/src/run-limits.ts`: a browser step gets 2 minutes, a run in which nothing happens for 10 is ended (outcome `stuck`), and a process that doesn't stop when asked is killed. Chrome on the person's computer also closes when its run is gone: the run says every few seconds that it still wants Chrome (`keepHostBrowser`), and the helper closes Chrome 2 minutes after the last time, or after 2 minutes without an answer from the app. The helper (version 5) closes one left open whenever it starts or a run's script ends. Closing Chrome yourself ends the run (`browser_closed`).

Broker Break only acts on people who consented, and only to remove their own data. That purpose is legitimate, but it doesn't change how a site's bot checks see us, or what its terms say. So this plan ranks options by how much they help **and** by whether they keep the project's promises: data stays local, nothing is sent to a site it doesn't already show, and the person stays in control.

## Why we're blocked today

What the code does now (`packages/browser/src/mcp.ts`, `Dockerfile`):

| Today                                                                               | What a bot check sees                                                                                                                                                                                        |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--headless` with Chromium's **headless shell** (`playwright install --only-shell`) | The headless shell is a separate, stripped build. Its user agent says `HeadlessChrome`, and it lacks GPU, media codecs and other things a normal Chrome has. This is the easiest browser on the web to flag. |
| `--isolated` (fresh in-memory profile every run)                                    | No cookies, no history, no clearance cookie from a challenge passed earlier. Every visit is a brand-new visitor, which is what scrapers look like.                                                           |
| `--no-sandbox`, Linux container, minimal fonts                                      | A Linux box with a handful of fonts and no GPU, while most real visitors run Windows or macOS.                                                                                                               |
| CDP automation (Playwright)                                                         | Standard signals such as `navigator.webdriver` and Runtime-domain side effects.                                                                                                                              |
| Searches back to back across sites                                                  | A burst of name searches from one IP within minutes.                                                                                                                                                         |

The IP itself is probably fine. On Jaiden's machine, Docker's traffic leaves through the home connection, which is a residential IP. That changes if someone installs on a cloud VPS (datacenter IP), which most bot vendors block on sight.

So a lot of the blocking is likely self-inflicted by the cheapest browser setup, and the first steps below fix that without any trickery.

## Test results, Dec 10 2026

Side-by-side on Jaiden's Mac (residential connection, VPN off; 23 people-search sites, homepage plus a "John Smith, Phoenix AZ" search, plus PeopleFinders' opt-out: 44 visits per browser, headed, fresh profile). Real page / challenge / blocked: plain Playwright Chromium 25/10/9, Patchright 41/1/2, Camoufox 38/2/4. Camoufox headless in Docker matched headed on the hardest sites. Only Patchright passed FastPeopleSearch; Nuwber blocked everyone. A blocked IP (a VPN) blocks every browser, a person's included, which `connection-block.ts` now detects. Full write-up: the community survey doc linked from the project.

So the agent's browser now runs on Patchright (`packages/browser/src/mcp-cli.cjs`), still headed under Xvfb, since Patchright's own benchmarks drop sharply headless. Chrome on the person's computer is the fallback.

Camoufox is the second choice, under **Settings > The agent's browser** (`packages/browser/src/camoufox.ts`). It's about 650 MB, so a person downloads it from that card, into the data folder, rather than every image carrying it. It runs on its own Playwright (`playwright-core-camoufox`, 1.62), since Camoufox's automation protocol is pinned below the 1.65 Patchright uses; the MCP tools are the same. Its fingerprint is made once per profile and saved with it, so a site sees the same computer on every run. Switching browsers sends the sites that blocked the agent back to be searched on the next run. Google Chrome isn't offered in the container: it has no Linux build for Apple Silicon. The live view now works through a small bridge beside the browser (`live-bridge.cjs`, Playwright's screencast) instead of a DevTools port, so it works for both browsers and follows the newest tab.

## Ranked options

Effort: S (a day or two), M (about a week), L (more). Success is my estimate of how many of the 19 blocked sites it would unblock on its own; we'll replace guesses with real numbers from step 1.

| #   | Option                                                                                  | Effort | Expected success           | Cost                                                       | Main risks                                                 | Recommend          |
| --- | --------------------------------------------------------------------------------------- | ------ | -------------------------- | ---------------------------------------------------------- | ---------------------------------------------------------- | ------------------ |
| 1   | Record which bot check blocked us                                                       | S      | none by itself             | free                                                       | none                                                       | **Yes, first**     |
| 2   | Run a real Chromium (not the headless shell), headed in a virtual display               | S      | medium                     | +~150 MB image, more RAM                                   | low                                                        | **Yes**            |
| 3   | Keep a persistent profile per broker, and pace the work                                 | S      | medium, multiplies 2 and 5 | disk                                                       | cookies are tracking data, store them encrypted            | **Yes**            |
| 4   | Opt-out channels that skip the search page                                              | M      | high for coverage          | free or postage                                            | blind requests are harder to confirm                       | **Yes**            |
| 5   | Hand the challenge to the person, with a live view of the browser                       | M      | very high                  | person's time, about 30 s per site every few weeks         | exposing a live browser safely                             | **Yes**            |
| 6   | Run the browser on the person's own computer                                            | M to L | high                       | computer must be on                                        | agent near the person's real accounts                      | **Yes, later**     |
| 7   | Search engines to find listing URLs                                                     | S      | medium                     | free, or a paid API                                        | names sent to a search provider                            | Maybe              |
| 8   | Identify honestly as a signed agent (Web Bot Auth)                                      | S to M | low today                  | free                                                       | brokers may just block it                                  | Watch              |
| 9   | Stealth patches and anti-detect browsers                                                | S to M | medium, decays             | maintenance                                                | deception, ToS, unvetted browser binaries handle PII       | No                 |
| 10  | Agent tries a simple CAPTCHA itself, then hands off (Jaiden's idea, decided Dec 7 2026) | M      | low to medium on its own   | free with the agent's own model; 2 to 8 GB for a local one | site terms, images sent to a cloud AI, Claude may decline  | **Yes**, see below |
| 11  | Paid CAPTCHA-solving services                                                           | S      | high                       | per solve                                                  | sends pages to third parties, often human farms            | No                 |
| 12  | Residential proxy pools                                                                 | S      | medium                     | monthly fee                                                | third party sees all traffic, sourced from others' devices | No                 |

### 1. Record which bot check blocked us

When a scan reports `blocked`, also record the vendor (Cloudflare, HUMAN/PerimeterX, DataDome, Akamai, reCAPTCHA, hCaptcha, a site's own wall) and the kind of challenge (invisible check that failed, checkbox, image puzzle, press-and-hold, hard 403). The page usually names it in its markup, scripts or response headers, so the agent can tag it without new personal data.

- Add `block_vendor` and `block_kind` to the report evidence, and show them on the "Search by hand" card.
- Re-run the 19 sites after each step below and keep a small table in `docs/spikes.md`.
- Without this we can't tell which steps worked.

### 2. Run a real Chromium, headed, in a virtual display

Install full Chromium (or Chrome for Testing) instead of the headless shell, and run it headed inside the container under Xvfb, with common fonts installed. Nothing is faked: it is simply a normal browser instead of a stripped one. Chromium's newer `--headless=new` mode is the same browser binary and is a cheaper middle step if Xvfb is a hassle.

- Change the `app-browser` target in the `Dockerfile` and the args in `playwrightMcpServer`.
- Passive checks (Cloudflare's non-interactive challenge, for example) often pass once the browser stops announcing itself as headless.
- Sandbox: try to drop `--no-sandbox` by giving the container the seccomp profile Chromium needs. That is a security improvement anyway.

### 3. Persistent profile per broker, and pacing

Replace `--isolated` with a `--user-data-dir` per broker inside the data volume, so cookies (including clearance cookies such as Cloudflare's `cf_clearance`) survive between runs. A site that let us in once usually lets us back in for days or weeks.

- One profile per broker, never shared, so one site's cookies don't follow the person to another.
- Profiles hold tracking data about the household's activity. Keep them in the data volume, under the vault's protection where possible, and let the person wipe them from Settings.
- Pacing: one broker at a time, a few seconds between actions, spread a household's scans across hours instead of minutes, and back off for a day after a block instead of retrying.

### 4. Opt-out channels that skip the search page

Often we don't need the search page at all. Ranked by reach:

- **California DROP** (residents only). One request covers every registered data broker. Brokers have had to process DROP requests every 45 days since Aug 1 2026. For anyone in California this is the biggest single win, and it never touches a bot check. The catalog already lists `drop` as a method; wire it to a person task (the person signs in to DROP with their own identity check, so an agent can't file it for them).
- **Email requests.** Many brokers accept a removal request by email under their published policy: "please remove any records for this name at this address." No search page, no CAPTCHA. We send only what the person approved for that broker. The trade-off is that we can't confirm a specific listing, so the recheck matters more.
- **Parent-company suppression.** Several brands share a back end (the catalog's `covers` field). One suppression form at the parent can clear many sites, which cuts the number of protected pages we have to visit.
- **State authorized-agent requests.** In states whose law allows an authorized agent (California, Colorado, Oregon, and others in `PRIVACY_LAWS`), Broker Break can file deletion requests for the person, usually by email or web form, with a signed permission letter. Not available to Arizona residents, who have no such law yet (AGENTS.md rule 6).
- **Postal mail.** Slow, but no bot check exists. Could print letters for the person or use a print-and-mail API, which would see the letter's contents.
- **Direct opt-out URLs.** Some opt-out forms take the listing URL and an email and have no search step. They often still carry a CAPTCHA, so this pairs with option 5.

### 5. Hand the challenge to the person, with a live view

When the agent meets a challenge it can't pass, it pauses with the browser still open and sends the person a message (Discord now, phone later) with a link. The link opens a live view of that browser in the dashboard, the person clicks the box or does the puzzle, and the agent carries on. Because of option 3, that clearance usually lasts for weeks, so the person sees these rarely.

- This is the fallback after the agent's two tries under AGENTS.md rule 3 (option 10). It is also how the paid services stay reliable: they use people for the hard parts.
- Building blocks: a CDP screencast or noVNC on the Xvfb display, shown through the existing dashboard, behind its sign-in and passkeys. Reuse the short-lived, single-use link design from the phone QR flow (PR 169).
- Time limit: the agent waits a few minutes, then reports `blocked` as it does today.
- The same live view lets the person watch any run, which builds trust.

### 6. Run the browser on the person's own computer

The architecture plan already has "host option later." A small host helper runs a real Chrome (a dedicated profile, never their everyday one) on their Mac or PC, and the container drives it over CDP. The site sees a real GPU, the person's own fonts and OS, and their home IP.

- Strongest legitimate signal we can offer short of a human. Makes option 5 simpler too: the challenge appears in a window on their screen.
- Costs: the computer must be awake, it needs a per-OS installer, and the agent works close to the person's real accounts. A dedicated profile and the existing safe-tools list keep that contained.
- Apple's Private Access Tokens, which let Safari on macOS and iOS skip some challenges, don't help here: they work in Safari, not Chrome.

### 7. Search engines to find listing URLs

Search "Jane Doe Phoenix site:spokeo.com" on a search engine instead of the broker's own search. The listing URL is what the opt-out form needs. `discover.md` already does web searches.

- Search engines block automation too, so this may need a search API (Brave, Bing). That sends the person's name and city to the API provider. Make it opt-in, and say so in Settings.
- Results are often stale, so treat them as leads that still need a recheck.

### 8. Identify honestly as a signed agent

Cloudflare and an IETF working group ("Web Bot Auth") are standardizing a way for agents to sign their requests so sites can recognize them. Sites decide whether to allow them, and people-search sites have every reason not to. Worth watching, since it's the honest long-term answer, but not a fix today.

### 9. Stealth patches and anti-detect browsers (not recommended)

Plugins and patched browsers (playwright-extra stealth, Camoufox, CloakBrowser and similar) hide automation signals and fake a fingerprint. They work for a while, then vendors catch up.

- It is deliberate deception of the site, a clear terms-of-service violation, and an awkward thing for an open-source privacy tool to ship by default.
- A patched browser binary from a small project would be handling the household's personal data. That is a supply-chain risk we'd have to vet on every release.
- Options 2, 3 and 6 get most of the benefit honestly: a real browser on a real machine doesn't need disguising.

### 10. The agent tries a simple CAPTCHA, then hands off (decided)

Jaiden decided on Dec 7 2026: when the CAPTCHA is a simple kind, such as "type the characters in this picture" or "select every square with a crosswalk", the agent tries it. If the first answer fails, it tries once more. If that fails too, the person gets it through their messaging channel, with a picture of the first CAPTCHA and a plain-English note of what the agent answered and that it was wrong.

Built Dec 7 2026: AGENTS.md rule 3 and its CAPTCHAs section, the playbooks, the `captcha` block on reports, the handoff, the Settings switch and the local model.

**Who answers.** In this order:

1. A local vision model, if the person downloaded one in Settings. Nothing leaves the machine. It needs a 2 to 8 GB download; Docker on macOS has no GPU access, so serve it from Ollama on the host (already the second agent option) rather than on the container's CPU.
2. Otherwise, the agent's own model, which already sees the page. No new party sees anything, but the picture does go to that AI's provider, as every page the agent reads already does.
3. Never a solving service or other third party (option 11).

**What it won't try.** Press-and-hold, sliders, audio, and "checking your browser" pages. Those score the browser rather than ask a question, so an answer doesn't help; options 2, 3 and 6 do.

**The handoff message.** The challenge in the picture will have expired by the time the person reads it, so the message is context, not the thing to solve. It says, for example: "Spokeo asked which squares show a crosswalk. I picked squares 2, 5 and 7, and it said that was wrong; I tried a second puzzle and that failed too. Open the page and do it yourself, or open the live view." Then it links the live view (option 5) or the search and opt-out links, as tasks do today.

How it works:

- `pd next` hands out `captcha` with every job: `tries` (2, or 0 when the household turned them off) and `answeredBy` (`local_model`, `yourself` or `nobody`).
- With a local model, the agent screenshots only the puzzle and calls `pd captcha ask` (MCP `ask_captcha_model`), which sends the picture and the puzzle's own words to the household's Ollama.
- `pd report` takes a `captcha` block on `blocked`: kind, prompt, the answers tried, and the first puzzle's screenshot, sealed under the person like other evidence. The note on the task says it in plain English; the dashboard card and the Discord message show the picture; a text message says where to see it.
- Settings > CAPTCHAs has the switch (on by default, household-wide, only a person can change it) and the model: `qwen2.5vl:3b` suggested, run by the `ollama` service in the `captcha-model` compose profile or by Ollama on the host, downloaded from the dashboard or with `pd captcha model pull`.
- `UNBLOCK_PIPELINE` in `packages/core/src/captcha.ts` is bumped with each change that should help past blocks. Open "Search by hand" tasks and blocked opt-outs from an older pipeline are tried again on the next run: a search that gets through closes its task, one blocked again updates it (and its Discord message), and a retried opt-out closes its old puzzle task.

Still to do: count tries and successes per broker in the block telemetry (option 1), so we can see whether it's worth it.

**Risks to know about:**

- **Site terms.** Every broker's terms forbid automated access, and answering their CAPTCHA by machine is the clearest breach of them in this plan. The likely result is a block or an ignored request, not a lawsuit, and in the US the legal risk for automated access to public pages fell after _Van Buren_ and _hiQ v. LinkedIn_. It isn't zero, and an open-source project that ships this is easier for brokers to notice and push back on.
- **Claude may decline.** Anthropic's models are trained to be cautious about solving CAPTCHAs, so the built-in Claude agent may refuse or stop and report `blocked`. That's fine: it falls through to the person. A local model is the dependable path for the tries.
- **Small payoff.** Most blocks on the 19 sites are likely fingerprint checks, not picture puzzles, so expect this to help on a minority of sites. Options 2 and 3 matter more.

### 11. Paid CAPTCHA-solving services (not recommended)

Services like 2Captcha and CapSolver take the page or challenge and return a token, often by paying people per solve. They work well, but they send pages from a person's opt-out session to a third party, break the "data stays local" promise, and rule 3 still bans them. Leave them out.

### 12. Residential proxy pools (not recommended)

Unneeded for home installs, which already have a residential IP. Commercial pools route traffic through other people's devices, often enrolled through app SDKs they didn't understand, and the provider sees every request. If someone installs on a VPS, tell them to use the host option (6) from their home network instead.

## Recommended order

1. **Measure** (option 1): tag every block with its vendor and kind, and re-run the 19 sites.
2. **Stop looking like a bot** (options 2 and 3): real Chromium headed under Xvfb, a persistent profile per broker, pacing. Re-measure.
3. **Go around search** (option 4): DROP tasks for California residents, email requests, and parent-company suppression, so fewer sites need a search at all.
4. **Try, then bring the person in** (options 10 and 5): two tries at simple CAPTCHAs, then the handoff message with the puzzle's picture, and the live view over Discord, with clearance reused for weeks.
5. **Host browser** (option 6), now built: Chrome on the person's own Mac or PC, through the helper.

Steps 1 to 3 are small and could land in a week; step 4 is the one that makes the product reliable whatever the bot vendors do next.

## Sources

- California DROP: [DROP for data brokers](https://privacy.ca.gov/drop-for-data-brokers/), [Processing DROP requests](https://privacy.ca.gov/drop-for-data-brokers/process-drop-requests/), [Delete Request and Opt-out Platform](https://privacy.ca.gov/drop/)
- Headless detection: [Castle: detecting headless Chrome with Playwright](https://blog.castle.io/how-to-detect-headless-chrome-bots-instrumented-with-playwright/), [cside: headless browser detection](https://cside.com/blog/headless-browser-detection)
- Signed agents: [Cloudflare: signed agents](https://blog.cloudflare.com/signed-agents/), [IETF draft: HTTP Message Signatures for Bots](https://datatracker.ietf.org/doc/draft-ietf-webbotauth-httpsig-protocol/)
- Private Access Tokens: [Cloudflare: eliminating CAPTCHAs on iPhones and Macs](https://blog.cloudflare.com/eliminating-captchas-on-iphones-and-macs-using-new-standard)
