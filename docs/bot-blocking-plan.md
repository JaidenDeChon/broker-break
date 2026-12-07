# Contingency plan: getting past bot blocking

Status: plan, not built. Written Dec 7 2026 after a run on a real install where 19 people-search sites (Spokeo, Whitepages, FastPeopleSearch, BeenVerified, Radaris and others) blocked the agent's browser, so every scan ended `blocked` and became a "Search by hand" card (PR 168).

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

## Ranked options

Effort: S (a day or two), M (about a week), L (more). Success is my estimate of how many of the 19 blocked sites it would unblock on its own; we'll replace guesses with real numbers from step 1.

| #   | Option                                                                    | Effort | Expected success           | Cost                                               | Main risks                                                 | Recommend                      |
| --- | ------------------------------------------------------------------------- | ------ | -------------------------- | -------------------------------------------------- | ---------------------------------------------------------- | ------------------------------ |
| 1   | Record which bot check blocked us                                         | S      | none by itself             | free                                               | none                                                       | **Yes, first**                 |
| 2   | Run a real Chromium (not the headless shell), headed in a virtual display | S      | medium                     | +~150 MB image, more RAM                           | low                                                        | **Yes**                        |
| 3   | Keep a persistent profile per broker, and pace the work                   | S      | medium, multiplies 2 and 5 | disk                                               | cookies are tracking data, store them encrypted            | **Yes**                        |
| 4   | Opt-out channels that skip the search page                                | M      | high for coverage          | free or postage                                    | blind requests are harder to confirm                       | **Yes**                        |
| 5   | Hand the challenge to the person, with a live view of the browser         | M      | very high                  | person's time, about 30 s per site every few weeks | exposing a live browser safely                             | **Yes**                        |
| 6   | Run the browser on the person's own computer                              | M to L | high                       | computer must be on                                | agent near the person's real accounts                      | **Yes, later**                 |
| 7   | Search engines to find listing URLs                                       | S      | medium                     | free, or a paid API                                | names sent to a search provider                            | Maybe                          |
| 8   | Identify honestly as a signed agent (Web Bot Auth)                        | S to M | low today                  | free                                               | brokers may just block it                                  | Watch                          |
| 9   | Stealth patches and anti-detect browsers                                  | S to M | medium, decays             | maintenance                                        | deception, ToS, unvetted browser binaries handle PII       | No                             |
| 10  | Local vision model that solves CAPTCHAs (Jaiden's idea)                   | L      | low to medium              | 2 to 8 GB download, CPU/GPU                        | ToS, legal, breaks AGENTS.md rule 3, arms race             | **Decision needed**, see below |
| 11  | Paid CAPTCHA-solving services                                             | S      | high                       | per solve                                          | sends pages to third parties, often human farms            | No                             |
| 12  | Residential proxy pools                                                   | S      | medium                     | monthly fee                                        | third party sees all traffic, sourced from others' devices | No                             |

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

- This keeps AGENTS.md rule 3 ("never solve or bypass a CAPTCHA") exactly as written: the person does it. It is also how the paid services stay reliable: they use people for the hard parts.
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

### 10. Local vision model for CAPTCHAs (Jaiden's idea)

The idea: the person can opt in to download a small vision-language model into the container, which looks at screenshots and does simple actions, such as dealing with a CAPTCHA.

What would help, and what wouldn't:

- **Modern challenges are mostly not puzzles.** Cloudflare Turnstile, reCAPTCHA v3, DataDome and HUMAN score the browser's fingerprint and behavior. If they've already decided we're a bot, a model clicking the checkbox just gets another challenge or a loop. A model can't fix a bad fingerprint; options 2, 3 and 6 can.
- **Where image puzzles remain** (hCaptcha grids, some reCAPTCHA v2), small open models get some right and many wrong, and vendors rotate puzzle types to defeat exactly this.
- **Resources.** A useful model is a 2 to 8 GB download. Docker on macOS has no GPU access, so it would run on CPU, slowly. Running it through Ollama on the host (already our second agent option) avoids that.
- **Rules and risk.** Solving a CAPTCHA by machine breaks AGENTS.md rule 3, every broker's terms, and sits closer to "circumventing an access control" than anything else in this list. In the US, the legal risk of automated access to public pages is lower since _Van Buren_ and _hiQ v. LinkedIn_, but it isn't zero, and an open-source project that ships a CAPTCHA solver invites the brokers to fight it.

A version that fits the project: use the same optional local model for **everything except solving**. It can recognize which challenge is on screen (feeding step 1), read pages and fill ordinary forms more cheaply than a cloud model (saving tokens), and decide when to hand off to the person (step 5). It keeps the data local, which is the good part of the idea.

**Decision for Jaiden:** keep rule 3 and use a local model only for recognizing and handing off (recommended), or relax rule 3 for an opt-in local solver.

### 11. Paid CAPTCHA-solving services (not recommended)

Services like 2Captcha and CapSolver take the page or challenge and return a token, often by paying people per solve. They work well, but they send pages from a person's opt-out session to a third party, break the "data stays local" promise, and are banned by rule 3 already. Leave them out.

### 12. Residential proxy pools (not recommended)

Unneeded for home installs, which already have a residential IP. Commercial pools route traffic through other people's devices, often enrolled through app SDKs they didn't understand, and the provider sees every request. If someone installs on a VPS, tell them to use the host option (6) from their home network instead.

## Recommended order

1. **Measure** (option 1): tag every block with its vendor and kind, and re-run the 19 sites.
2. **Stop looking like a bot** (options 2 and 3): real Chromium headed under Xvfb, a persistent profile per broker, pacing. Re-measure.
3. **Go around search** (option 4): DROP tasks for California residents, email requests, and parent-company suppression, so fewer sites need a search at all.
4. **Bring the person in** (option 5): the live-view handoff over Discord, with clearance reused for weeks.
5. **Host browser** (option 6) when the host helper is built.

Steps 1 to 3 are small and could land in a week; step 4 is the one that makes the product reliable whatever the bot vendors do next.

## Sources

- California DROP: [DROP for data brokers](https://privacy.ca.gov/drop-for-data-brokers/), [Processing DROP requests](https://privacy.ca.gov/drop-for-data-brokers/process-drop-requests/), [Delete Request and Opt-out Platform](https://privacy.ca.gov/drop/)
- Headless detection: [Castle: detecting headless Chrome with Playwright](https://blog.castle.io/how-to-detect-headless-chrome-bots-instrumented-with-playwright/), [cside: headless browser detection](https://cside.com/blog/headless-browser-detection)
- Signed agents: [Cloudflare: signed agents](https://blog.cloudflare.com/signed-agents/), [IETF draft: HTTP Message Signatures for Bots](https://datatracker.ietf.org/doc/draft-ietf-webbotauth-httpsig-protocol/)
- Private Access Tokens: [Cloudflare: eliminating CAPTCHAs on iPhones and Macs](https://blog.cloudflare.com/eliminating-captchas-on-iphones-and-macs-using-new-standard)
