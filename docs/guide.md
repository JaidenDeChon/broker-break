# Broker Break user guide

This guide covers installing Broker Break, adding the people it protects, and the optional extras: the AI the agent uses, an opt-out email inbox, Discord messages and a redacted ID. It ends with backups, updates and troubleshooting.

Broker Break runs on your own computer in Docker, and the data stays there, encrypted. There's no Broker Break account or server. What does leave your computer:

- **The agent's work goes to the AI you choose**: Claude, ChatGPT, Gemini, another provider, or a model on your own computer, in which case it stays there. For each job the AI sees the details that one site's search or form needs (for example a name and city), and the pages the agent visits. A cloud AI processes that under your account's terms with it. [Let the agent work](#let-the-agent-work) lists who sees what for each choice. Job by job, though, **your chosen AI will see the full details of every person whose information it works to delete from the internet**, so if you don't want OpenAI, Anthropic or others to have that data, [use a local model](#use-a-local-model-ollama) whenever possible.
- **The agent's browser visits data broker sites**, which see what's typed into their forms, as they would if you did it yourself.
- **Discord messages**, if you set them up, include a person's display name and the site, never their details.
- **Your opt-out inbox** is read over IMAP, if you set that up.

This isn't legal advice.

## Install

You need [Docker](https://docs.docker.com/get-docker/): Docker Desktop on macOS and Windows, or Docker Engine with the Compose plugin on Linux. Start it before installing.

**Without a terminal (macOS and Windows):** on the [GitHub page](https://github.com/JaidenDeChon/broker-break), click **Code**, then **Download ZIP**, and open the zip. In the folder that appears, double-click **Install Broker Break.command** (Mac) or **Install Broker Break.bat** (Windows). The first time, your computer stops it because it isn't from an app store:

- **Mac:** click **Done**, open **System Settings > Privacy & Security**, scroll down, click **Open Anyway** next to the installer's name, confirm with your password or Touch ID, and click **Open Anyway** again. A Mac install in Downloads, Desktop or Documents moves itself to a `broker-break` folder in your home folder, because macOS keeps background helpers out of those three.
- **Windows:** if the browser says the file isn't commonly downloaded, choose **Keep**. When Windows says it protected your PC, click **More info**, then **Run anyway**.

A window opens and asks the same questions as below.

**From a terminal, macOS and Linux:**

```sh
git clone https://github.com/JaidenDeChon/broker-break.git
cd broker-break
./install.sh
```

**Windows** (PowerShell):

```powershell
git clone https://github.com/JaidenDeChon/broker-break.git
cd broker-break
.\install.ps1
```

If PowerShell refuses to run scripts, run `Set-ExecutionPolicy -Scope Process Bypass` first. That allows scripts in this window only.

If you have [Bun](https://bun.sh) or Node.js, `bun run app:install` (or `npm run app:install`) runs the right installer for your system, on Windows too, with no execution policy change needed.

The installer:

1. Checks that Docker is installed and running.
2. Asks where to keep the data (only the first time; later runs keep the same place unless you pass `--data`). A Docker volume is the default and the best choice on every system. A folder you choose also works, but on macOS and Windows it's slower and its file locking is less reliable.
3. Builds the app. The first build takes a few minutes.
4. Creates the vault key in `secrets/vault.key` and shows its **recovery code** once. Save the code in a password manager. Without the key file or the code, the data can't be decrypted by anyone, you included.
5. Starts the app and optionally asks which AI the agent should use, with its key (see [Let the agent work](#let-the-agent-work)).
6. Sets up the Broker Break helper (see [Updating](#updating)).
7. Opens http://localhost:4321.

Run the installer again at any time. It keeps the existing key and data. Options (Windows names in brackets; `app:install` and `app:update` take either on Windows; with `npm run`, put `--` before them):

- `--update` (`-Update`): fetch the newest version first, then reinstall without asking anything.
- `--yes` (`-Yes`): don't ask anything; use a Docker volume and choose the AI later in the dashboard.
- `--data <folder>` (`-Data`): keep the data in a new or empty folder.
- `--dir <folder>` (`-Dir`): where to download the app when the installer isn't run from a clone.
- `--recover` (`-Recover`): rebuild a lost `secrets/vault.key` from the recovery code (see [Backups](#backups)).
- `--no-open` (`-NoOpen`): leave the browser closed.

If the window closed before you saved the recovery code, show it again under **Settings > Backups > Show recovery code** (this is noted in the activity log).

The dashboard only answers on this computer. It's not reachable from your network.

## First run

The first visit to http://localhost:4321 shows a short notice about what the app does and what it holds. Then it asks you to choose a dashboard password of at least 10 characters. The password protects the dashboard. It isn't the vault key, so changing it doesn't touch your data.

Once the password is set, you can also sign in with a passkey (your fingerprint, face or device PIN). Add one under **Settings > Signing in**; it asks for the password again first. The password keeps working beside any passkeys, and removing a passkey there signs out the browsers that used it. Change the password under **Settings > Signing in** with the current one: other browsers are signed out, and you can tick **Remove every passkey too** if someone else may have learned it, which takes the dashboard back. If it's forgotten, **Forgot it? Use the recovery code** on the sign-in page sets a new one and removes every passkey. Passkeys work at `localhost`, not at `127.0.0.1`, and a passkey made at one address only works at that address.

Until someone is added, the **Overview** is empty except for **Start setup**, which opens the setup guide: the AI agent, the people you're protecting, their opt-out email and inbox, breach watch, how often to check and what it may do, one step at a time. The last step turns it on. Steps that are already done (the installer sets up the AI, for example) are dimmed and skipped, and you can open any of them again. Each step saves as you go. The guide is under **Settings > Setup guide** too, and everything in it also has its own place in the app.

## Turn it on

You set Broker Break up once and turn it on, in the last step of the setup guide or with the **Agent** switch at the top right of every page. The first time, the switch opens the setup guide. From then on it runs by itself: it searches, files opt-outs, writes to data brokers, reads their answers, does what each one calls for, reminds the ones that stay silent, and starts over when someone's details come back. Nobody is asked anything along the way, and there's nothing to check on.

What it may do is asked once, in the setup guide's **What it may do** step, and can be changed under **Settings > Running by itself** (or per person, on their page):

- **Companies to write to:** which kinds of data broker get a letter. The list has more than 700, mostly from the data broker registries of California, Oregon and Texas, and it's refreshed from California's every month.
- **Send the redacted ID when a site insists:** off, those sites are left alone.
- **Give companies more details when they ask:** off, they're told a name, city and email address are enough.
- **Send me the results once a month:** off, nothing is sent. See [Once a month](#once-a-month).
- **Ask me to pass bot checks:** off, the agent moves on, tries the site again later, and writes to it if it takes mail.

Letters go out from each person's opt-out inbox, so it needs one that can send (see [Opt-out email](#opt-out-email)). At most 5 go out an hour and 40 a day per person, one to each company, and a company isn't asked again for half a year. A letter gives a name, city and email addresses, never a street, phone number or date of birth, and cites a law only where the person's state has one. The **Requests** page shows every company asked and where it stands, the whole list of companies, and what was settled without you.

If a company in a state with a privacy law misses its deadline, Broker Break writes down the facts for a complaint to that state's regulator. It never files one, since a complaint can be a sworn statement. It's there on the request if you ever want it.

Turning the switch off stops everything at once: no searches, forms or letters. If someone still lacks something, like an opt-out inbox, their card on the **Overview** says so and what it leaves out, and every page says when the AI isn't ready. An install from before the switch works as it did until you turn it on.

## Once a month

Broker Break can send you one message a month, so you know it's working without opening it. Pick where it goes once, in the setup guide's **What it may do** step or under **Settings > Running by itself**: an email address, Discord or a text message. An email goes out from an opt-out inbox that can send, so it needs nothing else set up. **Send a test** shows that it arrives, and **What it would say today** shows the message for the month so far.

It goes out on the 1st, from 9 in the morning where you are, and covers the month before: how many listings were removed and where, what came back and whether it was filed again, how many companies said they deleted someone's details, and how many searches finished. A month where nothing happened gets one too, since that it's still running is the point. If no search finished all month, it says that, and why when it knows. It never asks for anything, and replies to it are ignored.

The email and Discord message name people by their display names and companies by name. The text has only counts. None of them holds an address, phone number or link to a listing.

If the computer is off on the 1st, it goes out once the app is running again. A month missed altogether is skipped. If it can't be sent, the **Overview** and the **Messages** page say so and why, and it's tried again every few hours until it goes. Nothing is sent while the Agent is off.

## Add people

Open **People and Campaigns** and use **Add someone**:

- **Name to show here** is what the dashboard and messages call them. It doesn't need to be their full name.
- **Where they live:** any state or DC. See [States with a privacy law](#states-with-a-privacy-law) for what changes where there's one.
- **What to search for:** their full legal name and their current city at least. Add other names, past cities, phone numbers, emails, their date of birth and relatives' names if you have them. More details mean better matches and fewer listings to review by hand.
- **Email for opt-out forms:** see [Opt-out email](#opt-out-email).
- **Consent:** only add people who have said yes. Someone added without the box ticked is stored but paused, and isn't searched.

Each person has their own page (click them on **People and Campaigns**) with their details, opt-out email and inbox, how often they're checked, and links to their board, listings, credit freeze and report. Everything you enter is encrypted on this computer. **Show details** decrypts a person's details on screen, and each time it's used, that's noted in the activity log.

## Check frequencies and token usage

Under **People and Campaigns > Campaign settings for everyone**, for the whole household. A person's own page can give them different ones, and **Use the household setting** puts them back:

- **Check sites where someone is listed:** how often to look again at sites with an open listing, to see whether an opt-out worked or the listing came back. Weekly is the default.
- **Search every site:** how often to search the whole catalog for new listings. Monthly is the default.
- **Search the web:** how often the agent searches the open web for each person, to find sites the catalog doesn't cover. Monthly is the default.
- **Look for new data brokers:** how often the agent checks a public list of brokers for sites the catalog is missing. This one is for the whole household. Monthly is the default.

Each choice shows **Token usage: low, medium, high or very high**. That's a rough guide to how much of your AI plan or API budget the agent will use. A model on your own computer costs nothing per token, but runs slower. Checking more often finds things sooner and costs more.

To see what the agent actually used, open **Activity**. **Token use** shows the tokens each run's AI reported over the last day, week, month or year, the average per job, the cost Claude Code reports, and where the tokens went by job type, person and AI. A run's tokens are split evenly over its jobs, so those splits are approximate. Some local servers don't report tokens; their runs are listed as **Runs not counted**. Runs from `scripts/host-agent.sh` or an agent you run yourself aren't counted.

To watch a run as it happens, open **Runs**. Each run is laid out like a CI pipeline: a column per kind of job (searches, opt-outs, confirmations), a card per job with how it went and how long it took, and a live log of the job you pick: what the AI thought and said, and each tool call with what went in and what came back. While a run goes, the Overview shows a bar that links to it, and **Stop run** ends it. The log blanks out every detail you have on file and hides what tools sent back (whole web pages) until you press **Show details**, which is noted in Activity. Logs are kept for 30 days. Runs on your computer (`scripts/host-agent.sh`) and agents you run yourself don't write a log.

## Let the agent work

The agent does the searching and form-filling. Broker Break works with almost any AI, and you choose which under **Settings > AI agent** (the installer also asks). Whichever you pick, the agent gets the same two tools, the job list and a private headless browser, and the same limits. Your saved data, the key file and the browser stay on your computer every time.

What each choice needs, and who sees each job's details and the pages the agent reads:

- **Claude:** a token from `claude setup-token` (your Claude plan), or an Anthropic API key. Seen by Anthropic.
- **ChatGPT (OpenAI):** an [OpenAI API key](https://platform.openai.com/api-keys). A ChatGPT subscription isn't an API key. Seen by OpenAI.
- **Gemini (Google):** a [Gemini API key](https://aistudio.google.com/apikey). Seen by Google.
- **OpenRouter:** an [OpenRouter key](https://openrouter.ai/keys), for hundreds of models from many companies. Seen by OpenRouter and by the company that runs the model you pick.
- **Ollama:** Ollama and a model on your own computer (below). Seen by nobody else.
- **Any OpenAI-compatible API:** the API's address, a model id and, if it needs one, a key. Groq, Mistral, DeepSeek, xAI, Together, Azure OpenAI and most others work, as do local servers such as LM Studio, vLLM and llama.cpp. Seen by whoever runs that address; a server on your computer or home network keeps everything at home.
- **Your own agent (MCP):** an agent you start yourself, such as Codex, Gemini CLI, Cursor or Goose (below). Seen by whatever service that agent uses.

"Job details" means only what one site's search or form needs, for example a name and city, though over many jobs that adds up to everything you've entered. Each AI company handles them under your account's terms with it. OpenAI is asked not to store anything (`store: false`).

To set it up, open **Settings > AI agent**, pick one, fill in the model and key, and press **Save**. **Test connection** sends one small request with no personal details in it. The key is stored encrypted with your other data, and the dashboard never shows it again. Switching to another provider or address removes the saved key, so one company's key is never sent to another. The Overview page shows which AI is working under **Check now**.

From a terminal, the same is:

```sh
docker compose exec app pd agent show
printf '%s\n' "$KEY" | docker compose exec -T app pd agent use openai --model gpt-6-luna --key-stdin
docker compose exec app pd agent test
```

Model names change often. Use one from the provider's own list that can call tools ("function calling"). Then the app checks every hour for due work and starts the agent when there is some. **Check now** on the Overview page starts a check right away. Without a working AI, the app still tracks everything and queues the steps that need you, but nothing searches or files opt-outs.

How it runs: Claude and Ollama run through Claude Code inside the container, with its own shell, file and web tools turned off. Every other provider runs through Broker Break's own small agent loop, which talks to the provider's API and only ever calls the two tools. It sends the instructions, the job and what the browser reads, keeps only the last few pages in full so each request stays small, and stops after an hour or 60 turns a job.

Smaller and cheaper models make more mistakes: expect more matches sent to you for review and more jobs reported as needing a person.

### Use a local model (Ollama)

The agent can use a model running on your own computer through [Ollama](https://docs.ollama.com/integrations/claude-code), so searches and personal details never go to a cloud model and no token is needed. Claude Code still drives it, with the same tools and limits; Ollama answers in Claude's place.

1. Install Ollama and pull a model that can call tools, such as `ollama pull qwen3.5`. Cloud models (names ending in `cloud`) run on Ollama's servers, so Broker Break refuses them.
2. Give it a large context window: Ollama's default is too small for the agent's instructions and web pages, and it drops the overflow without saying so. Set `OLLAMA_CONTEXT_LENGTH=65536` (or more) where Ollama starts. With the usual Linux install that's `sudo systemctl edit ollama`, adding `Environment="OLLAMA_CONTEXT_LENGTH=65536"` under `[Service]`; on macOS and Windows, set it as a user environment variable and restart Ollama.
3. Let the container reach it. Docker Desktop (macOS and Windows) does this already. On Linux, Ollama listens only on `127.0.0.1`, which the container can't reach: in the same `systemctl edit ollama`, add `Environment="OLLAMA_HOST=172.17.0.1"` (Docker's bridge address; `ip addr show docker0` shows yours). Avoid `0.0.0.0`: Ollama has no password, so that lets anyone on your network use it.
4. Under **Settings > AI agent**, pick **Ollama**, enter `http://host.docker.internal:11434` and the model, and press **Save**, then **Test connection**.

Claude Code's own error reports and telemetry are turned off in this mode too. Installs from before the dashboard choice existed set `PD_OLLAMA_URL` and `PD_AGENT_MODEL` in `.env`; those still work until a choice is saved in the dashboard. Other local servers (LM Studio, vLLM, llama.cpp, or Ollama's own OpenAI-compatible address, `http://host.docker.internal:11434/v1`) work through **Any OpenAI-compatible API**, with the same reach and context-window advice.

### Use your own agent (Codex, Gemini CLI, Cursor and others)

Any agent that speaks [MCP](https://modelcontextprotocol.io) can do the work instead. Pick **Your own agent (MCP)** under **Settings > AI agent** and press **Save**, so the app stops starting its own runs. The same card then walks through the rest:

1. **Add Broker Break's tools to your agent.** Copy or download the MCP settings (`mcpServers`, the format most agents read) and paste them into your agent's MCP settings. A **Using Codex?** section has ready-made `codex mcp add` lines. Both servers start inside the container through `docker compose exec`, so the data, the key and the browser stay there. With the helper set up (Settings > Updates), the settings name the Broker Break folder, so the agent can start anywhere.
2. **Give it the instructions:** download `broker-break-agent.md` and add it as the agent's instructions.
3. **Ask it to start** with the message shown, copied with one click.

From a terminal, `pd agent mcp-config --compose-file "$PWD/compose.yaml"` and `pd agent instructions` print the same.

Broker Break can't limit an agent it doesn't start. Before you use one:

- Allow only the tools the card lists under **Keep it to these tools** (`allowTools` in the terminal output). The browser server offers others, such as running code in the page, that the built-in agent never gets.
- Turn off the agent's shell, file and web tools, or at least run it in an empty folder. The `secrets` folder next to `compose.yaml` holds the vault key, and a data broker page could try to talk an agent into reading it.
- Don't let it keep transcripts if you can help it: they would hold the details jobs hand out.
- Only a person may change which AI the agent uses or finish a step that needs you, but the app can only tell a person from an agent by what the command says it is. An agent with a shell could claim to be you, which is one more reason to turn its shell off.

### Run Claude Code on your computer instead

This is for Claude. If you'd rather Claude Code ran on your own computer, signed in as you (no token saved in the app), turn on **Settings > Run the agent on my computer**. When work is due, the app then asks the Broker Break helper on your computer (see [Updating](#updating)) to run Claude Code there, instead of starting a run itself. It asks the app what's due, starts Claude Code with the same limits as the built-in agent, and points both of its tools into the container, so your data, the key and the browser stay there. Claude Code runs in an empty folder with only those tools: your own Claude Code settings, hooks and plugins aren't loaded, and it keeps no transcript, since one would hold personal details. One run goes at a time. It needs Claude Code installed and signed in on that computer, and the computer awake; a run the helper can't take (it's off or busy) is asked for again the next hour.

The helper runs `scripts/host-agent.sh` (`scripts\host-agent.ps1` on Windows), which you can also run yourself from the Broker Break folder. `MAX_JOBS` (`-MaxJobs`) sets jobs per run (10 by default).

With Ollama chosen in the app, the script needs Ollama's address on your computer, and stops without it rather than using Claude instead: with Ollama's local address: `PD_OLLAMA_URL=http://localhost:11434 PD_AGENT_MODEL=qwen3.5 ./scripts/host-agent.sh` (`-OllamaUrl` and `-Model` on Windows).

## What needs you

While the switch is on, nothing does: see [Turn it on](#turn-it-on). This section is for an install that hasn't been switched on.

Some steps need a person: a listing the agent isn't sure is them, a CAPTCHA, a phone call, a site that wants an ID, or a confirmation link the app couldn't click. These appear under **Waiting on you** on the Overview page. For a simple picture CAPTCHA, the agent tries twice first; if both fail, the card shows a picture of the first puzzle and what the agent answered. Turn that off, or add a local model so those pictures stay on this computer, under **Settings > CAPTCHAs**: **Run Broker Break's own Ollama** starts one on this computer (through the helper), and **Download** fetches the model. When an update brings a better way past blocks, searches and opt-outs that were blocked are tried again on their own, and their cards are updated or closed. Each card has buttons for the exact pages to open (the search, the opt-out form, the listing, a confirmation link), the steps, and the possible answers. They can also come to Discord, where you answer by replying; the links stay in the dashboard, since they hold names.

Many people-search sites turn automated browsers away with a bot check. When that happens you get a **Search by hand** card with the site's search for that person. Open it, pass the check yourself, and paste the address of each result that's them (one per line), then **Save listings**: they land on the Board as found and are queued for opt-out like anything the agent finds. Answer **Not listed** if none are them, which counts as that site's search until the next sweep; **Skip** leaves it to the agent's next try a day later. From the command line: `pd task list --links` and `pd task done <id> --decision found --url <address>`.

If one site keeps turning the agent away, try the other browser under **Settings > The agent's browser**. The agent uses Chromium unless you choose **Camoufox**, a version of Firefox made to get past bot checks: press **Download Camoufox** (about 650 MB; a bar shows how it's going), then pick it. Some sites let one in and not the other. When you switch, sites that blocked the agent are searched again on its next run. Each browser keeps its own cookies.

On a Mac or Windows PC with Docker Desktop, you can go further and turn on **Use Chrome on my computer** there. Each run then opens Google Chrome on your computer and works in it, so sites see an ordinary Chrome on an ordinary computer and home connection, which gets past more bot checks than any browser inside Docker. Chrome uses a profile of its own for Broker Break, never your everyday one, keeps only cookies, site storage and settings between runs, and is only open while a run is going. You'll see its window; closing it stops the agent's browsing for that run. It needs Google Chrome installed, the Broker Break helper (see [Updating](#updating); update once if it was set up before this), and the computer awake. If Chrome can't open for a run, the run uses the browser above and says why in its log.

Whichever browser it is, it opens sites on the internet only. Pages can't use it to reach your computer, your router or anything else on your home network, and neither can the agent. If one tries, nothing there is reached, the run carries on, and its log says so. Broker Break's own connections, like the one to an AI model on your network, aren't affected. For this, Chrome on your computer goes out through Broker Break during a run, so it doesn't use a proxy set in your computer's settings.

If three different sites in a row show the agent the same access-denied page ("Sorry, you have been blocked"), the block is on your internet connection's address, not on the agent: open one of those sites in your own browser and you'll most likely be blocked there too. A VPN or proxy is the usual cause; turning it off, or unplugging the modem for about 10 minutes to get a new address, usually fixes it. Agents pause instead of collecting more blocks, you get one notice, and they test one site an hour. Once you've changed the connection, answer **Ok** on the notice and the next run tests a site straight away. When a site lets them in, they carry on, and the sites blocked meanwhile are searched again on the next run; opt-outs that stopped at the block stay as cards for you. `pd status` shows `connectionPaused` while it lasts.

The **Board** shows every listing by where its removal stands: found, submitted, needs you, removed, reappeared or failed. Open a card to see the link, the screenshot the agent took, the opt-out requests with any confirmation numbers, and the history. **Listings** shows the same listings as a sortable table.

When a removed listing comes back, it moves to **Reappeared** and a new opt-out is filed on its own. You get a heads-up, but nothing to do.

### Sites outside the catalog

The web search can find a person on a site the catalog doesn't cover. The agent can't opt out there, because nobody has written down how that site's opt-out works. You get a **Not in the catalog** step instead: open the link from the card, and if it's them, use the site's own opt-out and answer **Done**; otherwise answer **Not me**. If a later search finds the page again, you hear about it. The agent also reads that site's own pages and drafts how to opt out of it. You get a **Use this draft?** step: it shows the exact page or address and what would be sent there. Answer **Use** and agents search that site for everyone and opt out of the pages they find (on your install only), or **Don't use** to keep it by hand. A drafted site only ever gets a name, the listing's link and your opt-out address; anything more becomes a step for you. `pd brokers draft <slug>` prints the draft as YAML, ready to check and add to `brokers/` in a pull request. If the catalog later adds the site, the page moves there and the step becomes an ordinary "Is this them?" question, after which an agent files the opt-out.

When the new-broker check finds a data broker the catalog is missing, you get an **Add to the catalog?** step for each one. Answer **Draft** and an agent reads the site's own opt-out and drafts its entry, which comes back as a **Use this draft?** step; choose **Write it myself** to fill it in yourself; or answer **Skip**.

### The broker catalog page

**Broker catalog** (in the sidebar, and linked from Settings) lists every site agents work on, and the sites found outside the catalog. From there you can:

- **Add a site**: type its domain, then fill in how it's searched and how its opt-out works (or ask an agent to draft it).
- **Edit any site**, as a form or as YAML (the same as a file in `brokers/`). An edit of a shipped site stays yours until you choose **Use the shipped entry**; if an update changes the shipped one meanwhile, the page says so.
- **Remove** a site you added. One with history goes back to being handled by hand.
- **Copy YAML to share** your site or edit, ready for a pull request to `brokers/`.

What you add or change is kept in the database, so updates and catalog syncs never lose it. If an update ships a site you had added yourself, the shipped entry takes over and you get a heads-up. The same works from the CLI: `pd brokers show`, `add --file`, `edit <slug> --file`, `reset`, `remove` and `request-draft <domain>`. Only people can change the catalog; agents are refused.

### Google's "Results about you"

Each person also gets a one-time step to turn on Google's free [Results about you](https://myactivity.google.com/results-about-you) in their own Google account. Google then emails them when a search result shows their phone number, address or email, and lets them ask Google to remove it. No agent can do this, because it needs their Google sign-in.

### States with a privacy law

Nineteen states have a consumer privacy law in effect: California, Colorado, Connecticut, Delaware, Indiana, Iowa, Kentucky, Maryland, Minnesota, Montana, Nebraska, New Hampshire, New Jersey, Oregon, Rhode Island, Tennessee, Texas, Utah and Virginia. Their residents can make brokers stop selling their information, and the app also asks for it to be deleted. The laws have limits: none covers information a broker treats as public records, small businesses are left out, and in some states the right to delete doesn't reach data a broker bought elsewhere. For residents of these states, every opt-out cites their state's law: agents give it as the reason on forms, and steps you do by hand tell you what to say. Sites that refuse people in states without a privacy law are more likely to accept them. Florida's law only covers very large tech companies, so Florida is treated like a state without one.

Nevada has no full privacy law, but its residents can tell a data broker not to sell their information (NRS 603A.346), so their opt-outs at people search and other data broker sites cite that. It doesn't reach other kinds of site, like face search or genealogy sites, and showing a listing usually isn't a "sale" under it, so expect less from it than from a full privacy law. Oklahoma and Louisiana (January 2027), Alabama (May 2027) and Vermont (January 2028) have laws on the way; they'll be added as each takes effect.

In every other state, brokers don't have to remove anyone. Most do when asked under their own published policy, and that's what the app asks for.

### California

Each California resident also gets a one-time step to file a request through [DROP](https://privacy.ca.gov/drop/), the state's free Delete Request and Opt-out Platform. One DROP request reaches every data broker registered in California. They must delete the person's data and check again every 45 days, and the request stays on until it's cancelled. Filing it needs the person: the state checks California residency through its Identity Gateway or Login.gov. Keep the 8-digit DROP ID it gives you to check the status, and update the request when an email, phone number or car changes. A family member can file for someone with their permission.

DROP doesn't replace the rest of the app. It only reaches registered brokers, and brokers don't have to delete data they treat as public records, which is much of what people search sites show. So the app keeps searching and opting out for California residents as it does for everyone else.

## Opt-out email

Opt-out forms ask for an email address. Give each person an alias that isn't their main address, so brokers don't get the real one. Use a provider that accepts plus-addresses (`jane.optout+site@example.com`): some sites allow one opt-out per address, and the app then uses a `+tag` version for each extra listing.

Set the alias when adding someone, later on their page in **People and Campaigns**, or with:

```sh
docker compose exec app pd person edit <person-id> --optout-email jane.optout@example.com
```

Find a person's id with `docker compose exec app pd person list`.

### Confirmation emails

Many sites email a link that must be clicked before they remove anything. To have those clicked for you, give the app the alias inbox's IMAP login, under **Read confirmation emails** on the person's page (or in the setup guide). Use an app password, not the account's main password. From the command line:

```sh
docker compose exec -T app pd person mailbox set <person-id> \
  --host imap.fastmail.com --user jane.optout@example.com --password-file - < app-password.txt
```

On Windows (PowerShell):

```powershell
Get-Content app-password.txt | docker compose exec -T app pd person mailbox set <person-id> --host imap.fastmail.com --user jane.optout@example.com --password-file -
```

Then delete `app-password.txt`.

The app reads only that inbox, about once an hour. It opens confirmation links only from emails signed (DKIM) by the broker's own domain. If a link can't be clicked within two days, it becomes a step for you instead.

### The Email page

**Email** in the menu shows each person's inbox like a mail program: whether it's connected and when it was last checked (**Check** reads it now), then one thread per site with the opt-out emails the app sent and what the site wrote back. Only mail to and from broker sites is kept, encrypted; the rest of the inbox is skipped. Names and other details are blanked until you press **Show details**, which is noted in the activity log. A site's email whose signature checked out says **From** the site and its links can be clicked; one that didn't is marked **Sender not verified**. With sending turned on for that inbox, you can answer a site from the thread. Listing cards, steps, run results and Discord or text messages about a site link to its thread with **Emails**.

## Discord messages

Steps that need you can arrive as Discord messages, which you answer by replying. While Broker Break runs by itself there are none, unless you chose **Ask me to pass bot checks**. Your [monthly results](#once-a-month) can come here too.

1. In the [Discord developer portal](https://discord.com/developers/applications), create an application and a bot. Under **Bot**, turn on **Message Content Intent**, then copy the bot's token.
2. Invite the bot to a private server or channel with these permissions: View Channel, Send Messages, Read Message History and Add Reactions.
3. In Discord, turn on Developer Mode (Settings > Advanced). Then right-click the channel and your own name to copy their ids.
4. Under **Settings > Discord** , paste the token, the channel id and the user ids, and press **Send a test message**. The dashboard posts and reads replies itself, about every 30 seconds.

   Or, from the command line: paste the token into `secrets/discord_token`, run the installer again so the app can read it, and run:

   ```sh
   docker compose exec app pd discord setup --channel <channel-id> --user <your-user-id>
   docker compose --profile discord up -d
   ```

Each step arrives as one message. Reply to that message with an answer such as "done", "skip", "yes", "no", "match", "not me" or "ok". Only replies from the user ids you listed count. Messages name the person by their display name and the site, never their details. The **Messages** page shows what was sent and your replies, with **Send again** if a message got lost.

## Text messages (optional, paid)

Steps, and your [monthly results](#once-a-month), can also arrive as text messages through [Twilio](https://www.twilio.com/), which charges per text and for the number. In the US, texting from an ordinary number needs A2P 10DLC registration (or toll-free verification for a toll-free number) before carriers deliver it; Twilio walks you through it, and it can take days.

1. Buy a number in the Twilio console and finish its registration.
2. Under **Settings > Text messages** (or the setup guide), paste the Account SID and Auth Token (both from the console's front page), your Twilio number and the numbers to text. The dashboard sends texts and reads replies itself, every minute.
3. Or, from the command line: put `ACCOUNT_SID:AUTH_TOKEN` into `secrets/twilio`, run the installer again so the app can read it, and run, with your Twilio number and the numbers to text (each can answer):

   ```sh
   docker compose exec app pd sms setup --from +16025550100 --to +16025550111
   docker compose --profile sms up -d
   ```

Each step arrives as a text with a short number, like "#12". Reply with the number and your answer, like "12 done" or "12 skip"; the text lists the answers it takes. Only replies from the numbers you listed count. Since a text's sender can be faked, sending your redacted ID is never approved by text: those steps say to answer on the dashboard or in Discord. Replies are fetched from Twilio every minute, so nothing on the internet has to reach your computer. Texts carry the person's display name, the site and the step's short note, which go through Twilio and your carrier, so keep display names to first names or nicknames. Once a text is delivered or a reply handled, its words are removed from Twilio's message log (a removal that keeps failing for three days is noted in the activity log). Carriers' STOP and HELP words are left to Twilio. Only one of the dashboard and the `sms` service sends at a time; don't also run `pd sms sync` while either is running.

## Redacted ID

A few sites only remove a listing if they get a copy of a photo ID. A **redacted ID** is a photo of a physical photo ID, like a driver's license or state ID card, with the ID number, street address and any barcode covered, so only the name and face show. It's optional; without one, those few sites are skipped.

Open the person on **People and Campaigns** and find **Redacted ID**. Then either:

- **Use my phone.** A QR code appears. Scan it with your phone's camera (the phone must be on the same Wi-Fi) and take a photo of the ID. Then choose where to cover the number, address and barcode: **On my computer** sends the photo to the dashboard, which opens it on the bigger screen for you to drag the black boxes and save; **Here on my phone** does it on the phone. The dashboard shows when it's saved.
- **Choose a photo** (or drop one) that's already on this computer, and cover the same parts there.

The boxes are burned into the picture in your browser, and redrawing it drops the photo's hidden details (like where it was taken). Covered on the phone, the uncovered photo never leaves it. Sent to the computer, it crosses your Wi-Fi once and is kept only in the app's memory, never on disk, until you save, close the window or ten minutes pass. The app keeps an encrypted copy; **Show the ID on file** lets you check it, and each look is logged.

How the phone link stays safe: the dashboard itself only listens on this computer. When you press **Use my phone**, a second, tiny server starts on your network that accepts one photo for that one person and nothing else. The link carries a long random code, works once, and closes after ten minutes, when you close the dialog, or after ten wrong codes. It's plain HTTP on your own network, so use it at home, not on public Wi-Fi.

With Docker, turn it on or off under **Settings > This computer > Add an ID from a phone** (the installer also asks once). The helper saves your computer's network address in `.env` (`PD_PHONE_BIND` and `PD_PHONE_HOST`); if the address changes, turn it off and on again. If port 4322 is taken, change **Phone link** under **Ports** in the same card. If the phone can't open the link, check the address shown under the QR code (your network settings show the right one) and, on Windows or macOS, allow Docker through the firewall. Without Docker, `pd serve` finds the address itself; `--phone-host` sets it, `--phone-port` changes the port (4322) and `--no-phone-upload` turns it off.

From the command line:

```sh
docker compose cp redacted-id.png app:/tmp/id.png
docker compose exec app pd person id set <person-id> --file /tmp/id.png
docker compose exec app rm /tmp/id.png
```

The app keeps its own encrypted copy.

By default you're asked each time a site wants it, or the site is left alone while Broker Break runs by itself. To have it sent, turn on **Send the redacted ID when a site insists** under the person's page in **People and Campaigns** (or for everyone).

## Credit freeze

Listings on broker sites make it easier for someone to open credit in a person's name. The **Credit freeze** page explains how to freeze each person's file at Equifax, Experian and TransUnion, plus three extras (Innovis, NCTUE for phone and utility accounts, ChexSystems for bank accounts), with links and phone numbers. A freeze is in place within a business day, and a bureau has to lift it within an hour when asked online or by phone. Placing and lifting it is free: by US law at the three main bureaus, and by their own policies at the extras. Each person does it themselves; tick each bureau off as it's done so the household can see where things stand. From the command line: `pd freeze list <person-id>` and `pd freeze set <person-id> equifax`.

## Report

The **Report** page shows one person's record: every opt-out request with its date, method, confirmation number and outcome, every listing and its status, breaches and credit freezes. **Print** gives a clean black-on-white page (or save it as a PDF from the print dialog). It has no listing links or personal details beyond the name, but it does show confirmation numbers, which some sites accept for checking on a request. `pd person report <person-id>` prints the same as JSON.

## Breach watch

Broker Break can check each person's email addresses against [Have I Been Pwned](https://haveibeenpwned.com) and tell them which data breaches exposed them, with what was taken (passwords, phone numbers and so on). It's a plain lookup, so no agent runs and it uses no Claude tokens, but HIBP charges for an API key.

1. Buy a key at [haveibeenpwned.com/API/Key](https://haveibeenpwned.com/API/Key). The cheapest plan is enough.
2. Paste it under **Settings > Breach watch** (or the setup guide). Or put it in `secrets/hibp_key` and run the installer again so the app can read it.

The app then checks every week (change it under **People and Campaigns > Check for data breaches**). Each person gets one heads-up per batch of new breaches, naming the sites. Addresses are sent to HIBP only to look them up, and are never stored with the results. **Settings > Breach watch** lists everything found so far, by person, and **Check now** checks right away (a few seconds per address). From a terminal, `pd breaches list` and `pd breaches check` do the same.

## Backups

**Settings > Backups > Download backup** saves one encrypted file with everything: people, listings, history and screenshots. From the command line:

```sh
docker compose exec app pd backup --out /data/backups/today.bbbackup
docker compose cp app:/data/backups/today.bbbackup .
```

A backup can only be opened with the same vault key, or its recovery code. Keep the code and the backups in different places. **Settings > Backups > Show recovery code** shows the code again after you type the dashboard password (it's noted in the activity log).

**To restore a backup on the same install**, choose the file under **Settings > Backups > Restore a backup**, tick the box and click **Restore**. Everything goes back to how it was when the backup was made, including the dashboard password; what was there is moved to a `before-restore-<date>` folder in the data folder, not deleted. The app restarts on the restored data, and you sign in with the backup's password. A restore is refused while an agent run is going. If the install uses a vault passphrase, the restarted app asks for it on the dashboard first. Restoring from the dashboard needs Docker; with `pd serve` on its own, use `pd restore`.

**To restore on a new computer**, install Broker Break there. When the installer asks whether you're moving from another computer, type the old install's recovery code; the new install then uses the same key. Then restore the backup in the dashboard as above. (If you have the old `secrets/vault.key` file instead, put it in the new `secrets` folder before installing.) From a terminal, the old way still works:

```sh
docker compose down
docker volume rm broker-break_broker-break-data
docker compose run --rm --no-deps -T app pd restore - < today.bbbackup
docker compose up -d
```

**If `secrets/vault.key` is lost** but the data is still there, run the installer with `--recover` (`-Recover`). It asks for the recovery code, rebuilds the key file, and checks that it opens the data. The installer refuses to make a new key while old data exists, because a new key can't open it.

## Passphrase mode (optional)

By default the key in `secrets/vault.key` unlocks everything on its own, so restarts and scheduled runs need nobody. If you'd rather have no usable key on disk, lock the key file with a passphrase. The catch: after every restart of the computer or of Docker, nothing runs until you unlock it.

To turn it on, open **Settings > Passphrase**, type a passphrase twice (at least 12 characters), tick the box that says you've saved it, and click **Add the passphrase**. The helper (see Updating) puts the locked key file in `secrets/vault.key` and restarts Broker Break. From then on, after every start, the dashboard's address shows **Unlock Broker Break** and asks for the passphrase; once it's typed, the usual sign-in follows. **Forgot it? Use the recovery code** on that page unlocks with the recovery code instead. The same card changes the passphrase or takes it off.

The unlocked key stays in memory, shared by the app and the Discord service, until they have all stopped (`docker compose down`, or a restart of Docker or the computer). Your recovery code still works, and backups are the same as before.

What it protects: a stolen disk, or a copy of the `secrets` folder, is useless without the passphrase. What it doesn't: anything running inside the container while it's unlocked, including the agent, can still use the key.

From a terminal, `pd vault lock`, `unlock`, `forget` and `plain` do the same by hand (`docker compose exec app pd vault ...`); `lock` and `plain` print a `key` line for `secrets/vault.key`, after which the containers need `docker compose up -d --force-recreate`.

## Updating

**Settings > Updates** says which version you have, whether there's a newer one and what changed, and has an **Update now** button. Updating downloads the newest version, rebuilds the app and restarts it, which takes a few minutes; your people, listings, settings and key stay as they are. The dashboard asks you to sign in again afterwards. To see what's new, the dashboard asks GitHub about once an hour while that card is open; GitHub sees your address, as with any visit.

The app runs in Docker and can't rebuild itself, so the button asks the **Broker Break helper**, a small program the installer sets up on your computer. It starts when you log in (a Login Item called `org.brokerbreak.helper` on a Mac, a scheduled task called "Broker Break helper" on Windows, a systemd user service on Linux), asks the app every few seconds whether you clicked a button that needs it, and does only that: it knows no other actions, and only someone signed in to the dashboard can ask. It talks to the app on this computer only, with a token from `secrets/helper_token`; the app holds only the token's hash, so nothing inside Docker, the agent included, can act as the helper. If the computer restarts mid-update, the card says the update didn't finish; click Update now again. Its code is [`scripts/helper.sh`](../scripts/helper.sh) and [`scripts/helper.ps1`](../scripts/helper.ps1); `helper.sh uninstall` (or `helper.ps1 uninstall`) removes it.

With a vault passphrase (see above), the updated app asks for it on the dashboard once it's back.

An install from before the helper existed shows a **Download for Mac / Windows / Linux** button in the same card instead. Open that file once on the computer Broker Break runs on: it finds the install through Docker, updates it and sets up the helper.

From a terminal, `./install.sh --update` (`.\install.ps1 -Update`) does the same: in a git clone it runs `git pull --ff-only`, which stops rather than merge if your copy has its own commits; otherwise it downloads the newest version from GitHub and replaces the app's files, keeping `.env` and `secrets/`. `bun run app:update` runs it on any system. Database changes apply on their own at start-up. Use the installer rather than `docker compose up` alone: it also creates any new secret files the update expects.

## Removing someone

**Remove**, on a person's page in **People and Campaigns**, deletes everything stored about a person, including screenshots and messages. It can't be undone. Messages already posted in Discord stay there; delete them in Discord if you want them gone.

## Troubleshooting

- **"Docker is installed but not running":** start Docker Desktop and wait until it says it's running. On Linux, run `sudo systemctl start docker`, and add yourself to the `docker` group so `docker` works without `sudo`.
- **Something seems stuck:** **Settings > This computer > Troubleshooting** has **Restart Broker Break** and **Show the recent log** (what the app has been doing, and errors). Every change in that card, and the Ollama switch under CAPTCHAs, restarts Broker Break, so you sign in again; the card shows how it went.
- **The dashboard doesn't load:** start Docker Desktop if it isn't running, then double-click the installer again (it repairs an install and keeps your data). From a terminal, `docker compose ps` shows whether the app is up, and `docker compose logs app` why not.
- **Forgot the dashboard password:** on the sign-in page, click **Forgot it? Use the recovery code**, type the recovery code and a new password. This signs out every browser and removes every passkey. Without the recovery code, set one from a terminal in the Broker Break folder, which does the same:

  ```sh
  read -rs pw && printf '%s' "$pw" | docker compose exec -T app pd dashboard password
  ```

  On Windows (PowerShell):

  ```powershell
  $pw = Read-Host -AsSecureString; [Net.NetworkCredential]::new("", $pw).Password | docker compose exec -T app pd dashboard password
  ```

- **"Too many tries":** after five wrong passwords, sign-in waits a minute.
- **Nothing is happening:** open **Settings > AI agent**. It says **Not ready** and why when a key or model is missing, and **Test connection** shows what the provider answers. Then look at **Activity** for the latest checks. "Agent couldn't start" usually means the key is missing, expired or out of credit.
- **A listing is marked Failed:** that happens when a site refused the opt-out, when you skipped a step, or when the listing was still there after three opt-outs. Open it on the Board to see the screenshots and what the site said. Site errors and timeouts are retried on their own and don't count.
- **Port 4321 is taken:** if the dashboard opens, change it under **Settings > This computer > Ports**; the page moves to the new address by itself. If it doesn't open, set `PD_DASHBOARD_PORT=8321` (any free port) in `.env` next to `compose.yaml` and double-click the installer again, then open http://localhost:8321.
- **Permission denied on Fedora or RHEL:** SELinux blocks Docker from reading `secrets/` and a data folder. Run `chcon -Rt container_file_t secrets` (and the same for a data folder), then run the installer again.
