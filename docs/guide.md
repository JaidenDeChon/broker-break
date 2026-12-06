# Broker Break user guide

This guide covers installing Broker Break, adding the people it protects, and the optional extras: an agent token, an opt-out email inbox, Discord messages and a redacted ID. It ends with backups, updates and troubleshooting.

Broker Break runs on your own computer in Docker. Nothing is sent to a company: the only things that reach the internet are the agent's browser (visiting data broker sites) and, if you set one up, the check of your opt-out inbox. This isn't legal advice.

## Install

You need [Docker](https://docs.docker.com/get-docker/): Docker Desktop on macOS and Windows, or Docker Engine with the Compose plugin on Linux. Start it before installing.

**macOS and Linux:**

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

The installer:

1. Checks that Docker is installed and running.
2. Asks where to keep the data. A Docker volume is the default and the best choice on every system. A folder you choose also works, but on macOS and Windows it's slower and its file locking is less reliable.
3. Builds the app. The first build takes a few minutes.
4. Creates the vault key in `secrets/vault.key` and shows its **recovery code** once. Save the code in a password manager. Without the key file or the code, the data can't be decrypted by anyone, you included.
5. Optionally asks for a Claude token (see [Let the agent work](#let-the-agent-work)).
6. Starts the app and opens http://localhost:4321.

Run the installer again at any time. It keeps the existing key and data. It takes `--yes` to skip the questions, `--data <folder>` to choose a folder, and `--no-open` to leave the browser closed (`-Yes`, `-Data` and `-NoOpen` on Windows).

The dashboard only answers on this computer. It's not reachable from your network.

## First run

The first visit to http://localhost:4321 shows a short notice about what the app does and what it holds. Then it asks you to choose a dashboard password of at least 10 characters. The password protects the dashboard. It isn't the vault key, so changing it doesn't touch your data.

## Add people

Open **Campaign** and use **Add someone**:

- **Name to show here** is what the dashboard and messages call them. It doesn't need to be their full name.
- **Where they live:** only Arizona is supported in this version. Other states are listed but can't be picked yet.
- **What to search for:** their full legal name and their current city at least. Add other names, past cities, phone numbers, emails, their date of birth and relatives' names if you have them. More details mean better matches and fewer listings to review by hand.
- **Email for opt-out forms:** see [Opt-out email](#opt-out-email).
- **Consent:** only add people who have said yes. Someone added without the box ticked is stored but paused, and isn't searched.

Everything you enter is encrypted on this computer. **Show details** decrypts a person's details on screen, and each time it's used, that's noted in the activity log.

## Check frequencies and token usage

Also under **Campaign**:

- **Check sites where someone is listed:** how often to look again at sites with an open listing, to see whether an opt-out worked or the listing came back. Weekly is the default.
- **Search every site:** how often to search the whole catalog for new listings. Monthly is the default.

Each choice shows **Token usage: low, medium, high or very high**. That's a rough guide to how much of your Claude plan or API budget the agent will use. Checking more often finds things sooner and costs more.

## Let the agent work

The built-in agent is Claude Code, running inside the container with only two tools: the job list and a headless browser. To turn it on:

1. Install Claude Code on your computer and run `claude setup-token`.
2. Paste the token when the installer asks, or put it in `secrets/claude_token` yourself and run `docker compose up -d`.

Then the app checks every hour for due work and starts the agent when there is some. **Check now** on the Overview page starts a check right away. Without a token, the app still tracks everything and queues the steps that need you, but nothing searches or files opt-outs.

To use another agent instead (Claude Code in your own terminal, a local model), see [`AGENTS.md`](../AGENTS.md).

## What needs you

Some steps need a person: a listing the agent isn't sure is them, a CAPTCHA, a phone call, a site that wants an ID, or a confirmation link the app couldn't click. These appear under **Waiting on you** on the Overview page, with the possible answers as buttons. They can also come to Discord, where you answer by replying.

The **Board** shows every listing by where its removal stands: found, submitted, needs you, removed, reappeared or failed. Open a card to see the link, the screenshot the agent took, the opt-out requests with any confirmation numbers, and the history. **Listings** shows the same listings as a sortable table.

When a removed listing comes back, it moves to **Reappeared** and a new opt-out is filed on its own. You get a heads-up, but nothing to do.

## Opt-out email

Opt-out forms ask for an email address. Give each person an alias that isn't their main address, so brokers don't get the real one. Use a provider that accepts plus-addresses (`jane.optout+site@example.com`): some sites allow one opt-out per address, and the app then uses a `+tag` version for each extra listing.

Set the alias when adding someone, or later with:

```sh
docker compose exec app pd person edit <person-id> --optout-email jane.optout@example.com
```

Find a person's id with `docker compose exec app pd person list`.

### Confirmation emails

Many sites email a link that must be clicked before they remove anything. To have those clicked for you, give the app the alias inbox's IMAP login. Use an app password, not the account's main password:

```sh
docker compose exec -T app pd person mailbox set <person-id> \
  --host imap.fastmail.com --user jane.optout@example.com --password-file - < app-password.txt
```

The app reads only that inbox. It trusts only emails signed (DKIM) by the broker's own domain, and it keeps only the link. If a link can't be clicked within two days, it becomes a step for you instead.

## Discord messages

Steps that need you can arrive as Discord messages, which you answer by replying.

1. In the [Discord developer portal](https://discord.com/developers/applications), create an application and a bot. Under **Bot**, turn on **Message Content Intent**, then copy the bot's token.
2. Invite the bot to a private server or channel with these permissions: View Channel, Send Messages, Read Message History and Add Reactions.
3. Paste the token into `secrets/discord_token`.
4. In Discord, turn on Developer Mode (Settings > Advanced). Then right-click the channel and your own name to copy their ids, and run:

   ```sh
   docker compose exec app pd discord setup --channel <channel-id> --user <your-user-id>
   docker compose --profile discord up -d
   ```

Each step arrives as one message. Reply to that message with an answer such as "done", "skip", "yes", "no", "match", "not me" or "ok". Only replies from the user ids you listed count. Messages name the person by their display name and the site, never their details. The **Messages** page shows what was sent and your replies, with **Send again** if a message got lost.

## Redacted ID

A few sites only remove a listing if they get a photo ID. If you want to allow that, make a copy of the ID with the number, address and barcode blacked out, then:

```sh
docker compose cp redacted-id.png app:/tmp/id.png
docker compose exec app pd person id set <person-id> --file /tmp/id.png
```

By default you're asked each time a site wants it. To send it without asking, turn on **Send the redacted ID without asking** under Campaign.

## Backups

**Settings > Export a backup** downloads one encrypted file with everything: people, listings, history and screenshots. From the command line:

```sh
docker compose exec app pd backup --out /data/backups/today.bbbackup
docker compose cp app:/data/backups/today.bbbackup .
```

A backup can only be restored with the same vault key (or its recovery code). Keep the key and the backups in different places.

**To restore** into a fresh install, start from the same `secrets/vault.key`, then:

```sh
docker compose down
docker volume rm broker-break_broker-break-data   # only if you're replacing the data
docker compose run --rm --no-deps -v "$PWD:/restore:ro" app pd restore /restore/today.bbbackup
docker compose up -d
```

**If `secrets/vault.key` is lost** but the data is still there, rebuild the key from the recovery code:

```sh
docker run --rm -v broker-break_broker-break-data:/data -v "$PWD/secrets:/keys" \
  -e PD_VAULT_KEY_FILE=/keys/vault.key broker-break:local pd init --recover "<recovery code>"
```

On Linux, the container user (uid 1000) needs write access to `secrets/` for that one command. Run `chmod 777 secrets` first and `chmod 700 secrets` afterward.

## Updating

```sh
git pull
./install.sh        # .\install.ps1 on Windows
```

The installer rebuilds the app and restarts it. Database changes apply on their own at start-up.

## Removing someone

**Campaign > Remove** deletes everything stored about a person, including screenshots and messages. It can't be undone. Messages already posted in Discord stay there; delete them in Discord if you want them gone.

## Troubleshooting

- **"Docker is installed but not running":** start Docker Desktop and wait until it says it's running. On Linux, run `sudo systemctl start docker`, and add yourself to the `docker` group so `docker` works without `sudo`.
- **The dashboard doesn't load:** run `docker compose ps` to see whether the app is up, and `docker compose logs app` to see why not. Before setup is finished, the log says it's waiting for `pd init`. The installer runs it.
- **Forgot the dashboard password:** set a new one. This signs out every browser:

  ```sh
  read -rs pw && printf '%s' "$pw" | docker compose exec -T app pd dashboard password
  ```

- **"Too many tries":** after five wrong passwords, sign-in waits a minute.
- **Nothing is happening:** check that `secrets/claude_token` holds a token, then look at **Activity** for the latest checks. "Agent couldn't start" usually means the token is missing or expired.
- **A site keeps failing:** after three tries a listing moves to **Failed**. Open it on the Board to see the screenshots and what the site said.
- **Port 4321 is taken:** change the left-hand port in `compose.yaml` (`"127.0.0.1:4322:4321"`) and run `docker compose up -d`.
