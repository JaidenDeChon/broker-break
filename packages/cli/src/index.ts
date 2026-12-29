#!/usr/bin/env bun
import { existsSync, readFileSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import {
  AGENT_PROVIDERS,
  type AgentProviderId,
  ALL_DECISIONS,
  addIdentifier,
  addListing,
  addPerson,
  agentProvider,
  askCaptchaModel,
  blockSummary,
  breachStatus,
  bridgeLeaseMs,
  captchaModelStatus,
  catalogEntry,
  checkBreaches,
  checkMail,
  clearCaptchaModel,
  completeTask,
  DEFAULT_MODEL_URL,
  defaultBrokersDir,
  describeAgent,
  describeBrowserProfile,
  describeCaptchaModel,
  draftYaml,
  editPerson,
  forgetBrowserProfile,
  forgetUnlocked,
  freezeStatus,
  fromRecoveryCode,
  generateKey,
  getAgentConfig,
  getCase,
  getPerson,
  HUMAN_STEPS,
  helperProgress,
  holdLease,
  type IdentifierInput,
  initialize,
  JOB_KINDS,
  type JobKind,
  keyFileText,
  listBreaches,
  listBrokers,
  listCases,
  listJurisdictions,
  listListings,
  listPeople,
  listTasks,
  listUserSettings,
  loadCatalog,
  lockKey,
  nextJob,
  normalizeIdentifier,
  openContext,
  PdError,
  parseIdentifierKind,
  personReport,
  pullCaptchaModel,
  queueHumanSteps,
  REPORT_RESULTS,
  type Report,
  readDiscordToken,
  readKey,
  readTwilioCredentials,
  removeCatalogEntry,
  removeIdDocument,
  removeIdentifier,
  removeMailbox,
  removePerson,
  reportJob,
  requestCatalogDraft,
  requirePerson,
  resetCatalogEntry,
  resolvePaths,
  restApi,
  restoreBackup,
  SUGGESTED_MODEL,
  saveCatalogEntry,
  setAgentConfig,
  setCaptchaModel,
  setDiscordSetup,
  setFrozen,
  setIdDocument,
  setMailbox,
  setOptOutEmail,
  setSmsSetup,
  settleKeyJob,
  setUserSetting,
  sodiumReady,
  status,
  syncCatalog,
  syncDiscord,
  syncSms,
  testAgent,
  toRecoveryCode,
  twilioApi,
  UNBLOCK_PIPELINE,
  unlockVault,
  writeBackup,
  writeKeyFile,
} from "@broker-break/core";
import { DEFAULT_WEB_DIR, serve, serveUnlock, setPassword } from "@broker-break/server";
import { Command, Option } from "commander";
import {
  agentInstructions,
  externalAgentConfig,
  finishHostRun,
  hostModelLines,
  hostPart,
  planHostRun,
  runAgent,
} from "./agent";
import { serveMcp } from "./mcp";

/**
 * pd: the one interface agents, the scheduler and people share.
 * Every command prints JSON on stdout. Failures print {"error": {...}} and exit 1.
 */

const program = new Command("pd")
  .description("Broker Break: find and remove personal info from data brokers")
  .option("--actor <name>", "who is running this command, for the audit log", process.env.PD_ACTOR ?? "cli")
  .option("--pretty", "indent JSON output", false)
  .showHelpAfterError();

const collect = (v: string, prev: string[] = []) => [...prev, v];
const actor = () => program.opts<{ actor: string }>().actor;
const context = () => openContext(resolvePaths(), actor());

const printError = (e: unknown) =>
  print({ error: { code: e instanceof PdError ? e.code : "internal", message: (e as Error).message } });

function print(data: unknown) {
  const pretty = program.opts<{ pretty: boolean }>().pretty;
  process.stdout.write(`${JSON.stringify(data, null, pretty ? 2 : undefined)}\n`);
}

function run<A extends unknown[]>(fn: (...args: A) => unknown | Promise<unknown>) {
  return async (...args: A) => {
    try {
      print(await fn(...args));
    } catch (e) {
      const error =
        e instanceof PdError
          ? { code: e.code, message: e.message, ...(e.details ? { details: e.details } : {}) }
          : { code: "internal", message: (e as Error).message };
      print({ error });
      process.exitCode = 1;
    }
  };
}

/* init ------------------------------------------------------------- */

program
  .command("init")
  .description("Create the vault key and database. Safe to run again.")
  .option("--recover <code>", "restore a lost key file from its recovery code")
  .option("--show-recovery-code", "show the recovery code again (logged)")
  .action(
    run(async (opts: { recover?: string; showRecoveryCode?: boolean }) => {
      const result = await initialize(resolvePaths(), {
        actor: actor(),
        recoveryCode: opts.recover,
        showRecoveryCode: opts.showRecoveryCode,
      });
      return {
        ...result,
        ...(result.recoveryCode
          ? {
              notice:
                "Save this recovery code in a password manager now. It's the only way back in if the key file is lost.",
            }
          : {}),
      };
    }),
  );

program
  .command("keygen")
  .description("Create only the vault key (for Docker, before the first start). Prints the recovery code.")
  .option("--out <file>", "where to write the key")
  .option("--stdout", "print the key file's contents instead of writing a file (the installers use this)")
  .option("--recover", "rebuild the key from a recovery code read from stdin, instead of making a new one")
  .action(
    run(async (opts: { out?: string; stdout?: boolean; recover?: boolean }) => {
      if (Boolean(opts.out) === Boolean(opts.stdout)) {
        throw new PdError("invalid_args", "Pass either --out <file> or --stdout.");
      }
      await sodiumReady;
      // A recovery code is read from stdin so it never appears in the process list or shell history.
      const key = opts.recover ? fromRecoveryCode((await Bun.stdin.text()).trim()) : generateKey();
      if (opts.out) writeKeyFile(opts.out, key);
      return {
        ...(opts.out ? { keyFile: opts.out } : { key: keyFileText(key).trim() }),
        ...(opts.recover
          ? {}
          : {
              recoveryCode: toRecoveryCode(key),
              notice:
                "Save this recovery code in a password manager now. It's the only way back in if the key file is lost.",
            }),
      };
    }),
  );

/* vault ------------------------------------------------------------ */

/**
 * A passphrase from a person, one line at a time from stdin: without echo on
 * a terminal (twice when setting one). Never an argument, so it stays out of
 * the process list and shell history.
 */
async function readPassphrase(confirm: boolean): Promise<string> {
  const tty = process.stdin.isTTY;
  const decoder = new StringDecoder("utf8");
  let pending = "";
  let ended = false;
  const ask = (prompt: string) =>
    new Promise<string>((done, fail) => {
      process.stderr.write(prompt);
      if (tty) process.stdin.setRawMode(true);
      let typed = "";
      let inEscape = false;
      const finish = (err?: PdError) => {
        process.stdin.off("data", onData).off("end", onEnd);
        if (tty) process.stdin.setRawMode(false);
        process.stdin.pause();
        if (tty) process.stderr.write("\n");
        if (err) fail(err);
        else done(typed);
      };
      // Reads what's buffered; true once a line is complete.
      const take = (): boolean => {
        while (pending) {
          const ch = [...pending][0]!;
          pending = pending.slice(ch.length);
          if (inEscape) {
            if (/[A-Za-z~]/.test(ch)) inEscape = false; // end of an arrow or function key
          } else if (ch === "\n" || ch === "\r") {
            if (ch === "\r" && pending.startsWith("\n")) pending = pending.slice(1);
            finish();
            return true;
          } else if (ch === "\u0003" || (ch === "\u0004" && !typed)) {
            finish(new PdError("cancelled", "Cancelled."));
            return true;
          } else if (ch === "\u001b") inEscape = true;
          else if (ch === "\u007f" || ch === "\b") typed = [...typed].slice(0, -1).join("");
          else if (ch >= " ") typed += ch;
        }
        return false;
      };
      const onData = (chunk: Buffer) => {
        pending += decoder.write(chunk);
        take();
      };
      const onEnd = () => {
        ended = true;
        if (typed) finish();
        else finish(new PdError("invalid_args", "No passphrase given."));
      };
      if (take()) return;
      if (ended) return onEnd();
      process.stdin.on("data", onData).on("end", onEnd);
      process.stdin.resume();
    });
  const first = await ask("Passphrase: ");
  if (confirm && (await ask("Again: ")) !== first) throw new PdError("passphrase_mismatch", "The two didn't match.");
  return first;
}

const vaultCmd = program
  .command("vault")
  .description("Passphrase mode (optional): lock the key file with a passphrase typed after each start");

vaultCmd
  .command("lock")
  .description("Print the key file's contents locked with a passphrase (read from the terminal or stdin)")
  .action(
    run(async () => {
      requirePerson(actor(), "set the vault passphrase");
      await sodiumReady;
      const paths = resolvePaths();
      const key = readKey(paths);
      return {
        key: lockKey(key, await readPassphrase(true)).trim(),
        next: "Put this line in secrets/vault.key in place of what's there, then restart. After every start, run: docker compose exec app pd vault unlock. Your recovery code still works.",
      };
    }),
  );

vaultCmd
  .command("unlock")
  .description("Unlock a passphrase-locked key until the container stops (passphrase from the terminal or stdin)")
  .action(
    run(async () => {
      await sodiumReady;
      return unlockVault(resolvePaths(), await readPassphrase(false));
    }),
  );

vaultCmd
  .command("forget")
  .description("Drop the unlocked key; new commands stop working until it's unlocked (restart to stop the app too)")
  .action(
    run(async () => {
      requirePerson(actor(), "lock the vault");
      return forgetUnlocked(resolvePaths());
    }),
  );

vaultCmd
  .command("plain")
  .description("Print the key file's contents without a passphrase, to turn passphrase mode off")
  .action(
    run(async () => {
      requirePerson(actor(), "remove the vault passphrase");
      await sodiumReady;
      return {
        key: keyFileText(readKey(resolvePaths())).trim(),
        next: "Put this line in secrets/vault.key in place of what's there, then restart. Unlocking is no longer needed.",
      };
    }),
  );

/* person ----------------------------------------------------------- */

const personCmd = program.command("person").description("Manage the people this install protects");

personCmd
  .command("add")
  .description("Add a person. Pass --consent once they've said yes; without it they stay inactive.")
  .requiredOption("--name <name>", "display name, shown on the dashboard")
  .requiredOption(
    "--state <state>",
    "where they live, as a code or name (`pd jurisdictions` lists the supported states)",
  )
  .option("--consent", "they agreed to be searched for and opted out", false)
  .option("--legal-name <name>", "full legal name, used to search", collect)
  .option("--alias <name>", "past or other names (repeatable)", collect)
  .option("--email <email>", "email address (repeatable)", collect)
  .option("--phone <phone>", "phone number (repeatable)", collect)
  .option("--address <address>", "current address (repeatable)", collect)
  .option("--past-address <address>", "a previous address (repeatable)", collect)
  .option("--city <city>", 'current city as "City, ST" (repeatable)', collect)
  .option("--past-city <city>", 'a previous city as "City, ST" (repeatable)', collect)
  .option("--dob <date>", "date of birth, YYYY-MM-DD")
  .option("--relative <name>", "a relative's name, to help judge matches (repeatable)", collect)
  .action(
    run(async (opts) => {
      const ctx = await context();
      const ids: IdentifierInput[] = [
        ...(opts.legalName ?? []).map((value: string) => ({ kind: "name" as const, value })),
        ...(opts.alias ?? []).map((value: string) => ({ kind: "alias" as const, value })),
        ...(opts.email ?? []).map((value: string) => ({ kind: "email" as const, value })),
        ...(opts.phone ?? []).map((value: string) => ({ kind: "phone" as const, value })),
        ...(opts.address ?? []).map((value: string) => ({ kind: "address" as const, value })),
        ...(opts.pastAddress ?? []).map((value: string) => ({ kind: "address" as const, value, current: false })),
        ...(opts.city ?? []).map((value: string) => ({ kind: "city" as const, value })),
        ...(opts.pastCity ?? []).map((value: string) => ({ kind: "city" as const, value, current: false })),
        ...(opts.dob ? [{ kind: "dob" as const, value: opts.dob as string }] : []),
        ...(opts.relative ?? []).map((value: string) => ({ kind: "relative" as const, value })),
      ];
      const added = addPerson(ctx, {
        displayName: opts.name,
        jurisdiction: opts.state,
        consent: opts.consent,
        identifiers: ids,
      });
      return opts.consent
        ? added
        : { ...added, notice: `Inactive until consent is recorded: pd person edit ${added.id} --consent` };
    }),
  );

personCmd
  .command("list")
  .description("List people with identifier counts (no identifier values)")
  .action(run(async () => listPeople(await context())));

personCmd
  .command("show <id>")
  .description("Show one person. --reveal decrypts identifier values and is logged.")
  .option("--reveal", "include decrypted identifier values", false)
  .action(run(async (id: string, opts: { reveal: boolean }) => getPerson(await context(), id, opts)));

personCmd
  .command("edit <id>")
  .description("Change a person's name, state, consent or active flag")
  .option("--name <name>", "new display name")
  .option("--state <state>", "new state")
  .option("--consent", "record consent (also activates)")
  .option("--no-consent", "withdraw consent (also deactivates)")
  .addOption(new Option("--activate", "resume work for this person").conflicts("deactivate"))
  .option("--deactivate", "pause work for this person")
  .option("--optout-email <email>", "the alias opt-out forms get instead of their own address")
  .action(
    run(async (id: string, opts) => {
      const ctx = await context();
      // Check the address before changing anything, so a bad one leaves no partial edit.
      if (opts.optoutEmail) normalizeIdentifier("email", opts.optoutEmail);
      const out = editPerson(ctx, id, {
        displayName: opts.name,
        jurisdiction: opts.state,
        consent: opts.consent,
        active: opts.activate ? true : opts.deactivate ? false : undefined,
      });
      if (!opts.optoutEmail) return out;
      setOptOutEmail(ctx, id, opts.optoutEmail);
      return { ...out, hasOptOutEmail: true };
    }),
  );

const idCmd = personCmd
  .command("id")
  .description("A redacted photo ID for sites that ask for one (sent only with approval or the auto-send setting)");

idCmd
  .command("set <personId>")
  .requiredOption("--file <path>", "image or PDF with the ID number, address and barcode blacked out")
  .action(run(async (personId: string, opts: { file: string }) => setIdDocument(await context(), personId, opts.file)));

idCmd.command("remove <personId>").action(run(async (personId: string) => removeIdDocument(await context(), personId)));

const mailboxCmd = personCmd
  .command("mailbox")
  .description("IMAP login for the person's opt-out inbox, so confirmation links are clicked for them");

mailboxCmd
  .command("set <personId>")
  .requiredOption("--host <host>", "IMAP server, like imap.fastmail.com")
  .option("--port <port>", "IMAP port", "993")
  .requiredOption("--user <user>", "login name")
  .requiredOption("--password-file <file>", 'file holding an app password; "-" reads stdin')
  .option("--starttls", "use STARTTLS instead of TLS from the start", false)
  .action(
    run(
      async (
        personId: string,
        opts: { host: string; port: string; user: string; passwordFile: string; starttls: boolean },
      ) => {
        const raw = opts.passwordFile === "-" ? await Bun.stdin.text() : readFileSync(opts.passwordFile, "utf8");
        return setMailbox(await context(), personId, {
          host: opts.host,
          port: Number(opts.port),
          user: opts.user,
          password: raw.trim(),
          secure: !opts.starttls,
        });
      },
    ),
  );

mailboxCmd
  .command("remove <personId>")
  .action(run(async (personId: string) => removeMailbox(await context(), personId)));

program
  .command("mail")
  .description("Opt-out inboxes")
  .command("check")
  .description("Look for confirmation emails and queue confirm jobs (or tasks when none arrive)")
  .action(
    run(async () => {
      const ctx = await context();
      const result = await checkMail(ctx);
      queueHumanSteps(ctx);
      return result;
    }),
  );

const discordCmd = program.command("discord").description("Send tasks to Discord and take answers from replies");

discordCmd
  .command("setup")
  .requiredOption("--channel <id>", "the channel the bot posts in")
  .requiredOption("--user <id>", "a Discord user id whose replies count (repeatable)", collect)
  .action(
    run(async (opts: { channel: string; user: string[] }) =>
      setDiscordSetup(await context(), { channelId: opts.channel, allowedUserIds: opts.user }),
    ),
  );

discordCmd
  .command("sync")
  .description("Post new tasks and read replies once")
  .action(
    run(async () => {
      const ctx = await context();
      queueHumanSteps(ctx);
      return syncDiscord(ctx, restApi(readDiscordToken(ctx)));
    }),
  );

discordCmd
  .command("run")
  .description(
    "Keep posting tasks and reading replies, and check opt-out inboxes (the discord service in compose.yaml)",
  )
  .option("--interval <seconds>", "seconds between passes", "30")
  .option("--mail-every <minutes>", "minutes between opt-out inbox checks", "10")
  .action(async (opts: { interval: string; mailEvery: string }) => {
    const every = Math.max(10, Number(opts.interval) || 30) * 1000;
    const mailEvery = Math.max(1, Number(opts.mailEvery) || 10) * 60_000;
    let lastMail = 0;
    try {
      const ctx = await waitForContext(actor());
      const owner = `cli:${process.pid}:${crypto.randomUUID()}`;
      for (;;) {
        try {
          if (Date.now() - lastMail >= mailEvery) {
            lastMail = Date.now();
            await checkMail(ctx);
          }
          // The dashboard runs this bridge too once it's set up there; only one may at a time.
          if (holdLease(ctx, "discord", owner, bridgeLeaseMs(every))) {
            queueHumanSteps(ctx);
            // The token is read each pass, so one pasted in the dashboard takes effect.
            const r = await syncDiscord(ctx, restApi(readDiscordToken(ctx)));
            if (r.posted || r.answered || r.failed) print({ at: new Date().toISOString(), ...r });
          }
        } catch (e) {
          printError(e);
        }
        await Bun.sleep(every);
      }
    } catch (e) {
      printError(e);
      process.exitCode = 1;
    }
  });

const smsCmd = program.command("sms").description("Text tasks through Twilio and take answers from replies (paid)");

smsCmd
  .command("setup")
  .requiredOption("--from <number>", "your Twilio number, like +16025550100")
  .requiredOption("--to <number>", "a number to text, whose replies count (repeatable)", collect)
  .action(
    run(async (opts: { from: string; to: string[] }) => setSmsSetup(await context(), { from: opts.from, to: opts.to })),
  );

smsCmd
  .command("sync")
  .description("Text new tasks and read replies once")
  .action(
    run(async () => {
      const ctx = await context();
      queueHumanSteps(ctx);
      return syncSms(ctx, twilioApi(readTwilioCredentials(ctx)));
    }),
  );

smsCmd
  .command("run")
  .description("Keep texting tasks and reading replies (the sms service in compose.yaml)")
  .option("--interval <seconds>", "seconds between passes", "60")
  .action(async (opts: { interval: string }) => {
    const every = Math.max(15, Number(opts.interval) || 60) * 1000;
    try {
      const ctx = await waitForContext(actor());
      const owner = `cli:${process.pid}:${crypto.randomUUID()}`;
      for (;;) {
        try {
          if (holdLease(ctx, "sms", owner, bridgeLeaseMs(every))) {
            queueHumanSteps(ctx);
            const r = await syncSms(ctx, twilioApi(readTwilioCredentials(ctx)));
            if (r.sent || r.answered || r.failed) print({ at: new Date().toISOString(), ...r });
          }
        } catch (e) {
          printError(e);
        }
        await Bun.sleep(every);
      }
    } catch (e) {
      printError(e);
      process.exitCode = 1;
    }
  });

personCmd
  .command("remove <id>")
  .description("Delete a person and everything stored about them")
  .requiredOption("--yes", "confirm the deletion")
  .action(run(async (id: string) => removePerson(await context(), id)));

const identifierCmd = personCmd.command("identifier").description("Add or remove a person's identifiers");

identifierCmd
  .command("add <personId>")
  .requiredOption("--kind <kind>", "name, alias, email, phone, address, city, dob or relative")
  .requiredOption("--value <value>", "the value")
  .option("--past", "a previous value, like an old address", false)
  .action(
    run(async (personId: string, opts: { kind: string; value: string; past: boolean }) =>
      addIdentifier(await context(), personId, {
        kind: parseIdentifierKind(opts.kind),
        value: opts.value,
        current: !opts.past,
      }),
    ),
  );

identifierCmd
  .command("remove <personId> <identifierId>")
  .action(
    run(async (personId: string, identifierId: string) => removeIdentifier(await context(), personId, identifierId)),
  );

/* status, jurisdictions, brokers ------------------------------------ */

program
  .command("status")
  .description("Summary counts for agents and people")
  .action(run(async () => status(await context())));

program
  .command("jurisdictions")
  .description("US states and DC, with each one's privacy law, if any")
  .action(run(() => listJurisdictions()));

const freezeCmd = program
  .command("freeze")
  .description("Credit freezes: which bureaus a person has frozen (they place freezes themselves)");

freezeCmd
  .command("list <personId>")
  .description("Bureaus, how to freeze at each, and which are done")
  .action(run(async (personId: string) => freezeStatus(await context(), personId)));

freezeCmd
  .command("set <personId> <bureau>")
  .description("Record that the person froze their file at a bureau (--off if they lifted it for good)")
  .option("--off", "record that it's no longer frozen")
  .action(
    run(async (personId: string, bureau: string, opts: { off?: boolean }) =>
      setFrozen(await context(), personId, bureau, !opts.off),
    ),
  );

personCmd
  .command("report <personId>")
  .description("One person's listings, every request sent and its outcome, breaches and freezes")
  .action(run(async (personId: string) => personReport(await context(), personId)));

const breachesCmd = program
  .command("breaches")
  .description("Breach watch: email addresses found in data breaches (Have I Been Pwned)");

breachesCmd
  .command("list")
  .description("Breaches on record, by person. Never shows which address.")
  .option("--person <id>", "only this person")
  .action(run(async (opts: { person?: string }) => listBreaches(await context(), opts.person)));

breachesCmd
  .command("check")
  .description("Check everyone's email addresses now, whether or not a check is due")
  .action(run(async () => checkBreaches(await context(), new Date(), { force: true })));

breachesCmd
  .command("status")
  .description("Whether a key is set, and when the last check ran")
  .action(run(async () => breachStatus(await context())));

const brokersCmd = program.command("brokers").description("The broker catalog");

brokersCmd
  .command("draft <slug>")
  .description(
    "A draft, a site added on this install, or an edited entry, as YAML for brokers/ (check it on the live site first)",
  )
  .action(run(async (slug: string) => ({ slug, yaml: draftYaml(await context(), slug) })));

const readYaml = async (file: string) => (file === "-" ? await Bun.stdin.text() : readFileSync(file, "utf8"));

brokersCmd
  .command("show <slug>")
  .description("One site's entry, as the catalog has it on this install")
  .action(run(async (slug: string) => catalogEntry(await context(), slug)));

brokersCmd
  .command("add")
  .description("Add a site to this install's catalog from a YAML entry (see brokers/_template.yaml). People only.")
  .requiredOption("--file <file>", "the entry as YAML, or - for stdin")
  .action(
    run(async (opts: { file: string }) =>
      saveCatalogEntry(await context(), undefined, { yaml: await readYaml(opts.file) }),
    ),
  );

brokersCmd
  .command("edit <slug>")
  .description("Replace a site's entry on this install. A shipped entry stays edited until reset. People only.")
  .requiredOption("--file <file>", "the entry as YAML, or - for stdin")
  .action(
    run(async (slug: string, opts: { file: string }) =>
      saveCatalogEntry(await context(), slug, { yaml: await readYaml(opts.file) }),
    ),
  );

brokersCmd
  .command("reset <slug>")
  .description("Drop this install's edit of a shipped entry. People only.")
  .option("--dir <dir>", "catalog folder", defaultBrokersDir())
  .action(run(async (slug: string, opts: { dir: string }) => resetCatalogEntry(await context(), slug, opts.dir)));

brokersCmd
  .command("remove <slug>")
  .description("Remove a site this install added. People only.")
  .action(run(async (slug: string) => removeCatalogEntry(await context(), slug)));

brokersCmd
  .command("request-draft <domain>")
  .description("Ask an agent to draft a site's entry from its own opt-out pages. People only.")
  .action(run(async (domain: string) => requestCatalogDraft(await context(), { domain })));

brokersCmd
  .command("validate")
  .description("Check every broker YAML file against the schema")
  .option("--dir <dir>", "catalog folder", defaultBrokersDir())
  .action(
    run((opts: { dir: string }) => {
      const { brokers, problems } = loadCatalog(opts.dir);
      if (problems.length) {
        throw new PdError("catalog_invalid", `${problems.length} problem(s) in the broker catalog.`, { problems });
      }
      return { ok: true, brokers: brokers.length };
    }),
  );

brokersCmd
  .command("sync")
  .description("Load the broker catalog into the database (pd next also does this when files change)")
  .option("--dir <dir>", "catalog folder", defaultBrokersDir())
  .action(run(async (opts: { dir: string }) => syncCatalog(await context(), opts.dir)));

brokersCmd
  .command("list")
  .description("Brokers in the database (catalog shows where each entry comes from)")
  .action(run(async () => listBrokers(await context())));

/* jobs -------------------------------------------------------------- */

program
  .command("next")
  .description("Get the next due job, with only the data it needs. Prints {job: null} when nothing is due.")
  .option("--person <id>", "only jobs for this person")
  .addOption(new Option("--kind <kind>", "only this kind of job").choices(JOB_KINDS))
  .option("--files-dir <dir>", "where to put files a job hands out (default <data>/jobs)")
  .action(
    run(async (opts: { person?: string; kind?: JobKind; filesDir?: string }) =>
      nextJob(await context(), { personId: opts.person, kind: opts.kind, filesDir: opts.filesDir, pace: true }),
    ),
  );

const RESULTS = REPORT_RESULTS.filter((r) => r !== "found");

program
  .command("report <jobId>")
  .description("Record a job's outcome. Use --input for a JSON report, or --result and its options.")
  .option(
    "--input <file>",
    'JSON report, like {"result": "found", "listings": [{"url", "matched", "confidence", "evidence"}]}; "-" reads stdin',
  )
  .addOption(new Option("--result <result>", "the outcome (found needs --input)").choices(RESULTS))
  .option("--ref <code>", "opt-outs: the confirmation number the site showed")
  .option("--evidence <file>", "opt-outs: screenshot of the confirmation page")
  .addOption(new Option("--step <step>", "opt-outs with needs_human: what the person has to do").choices(HUMAN_STEPS))
  .option(
    "--files-dir <dir>",
    "the folder passed to pd next: evidence has to be in it, and handed-out files are cleaned up",
  )
  .action(
    run(
      async (
        jobId: string,
        opts: { input?: string; result?: string; ref?: string; evidence?: string; step?: string; filesDir?: string },
      ) => {
        if (Boolean(opts.input) === Boolean(opts.result)) {
          throw new PdError("invalid_report", "Pass exactly one of --input or --result.");
        }
        let report: Report;
        if (opts.input) {
          const text = opts.input === "-" ? await Bun.stdin.text() : readFileSync(opts.input, "utf8");
          try {
            report = JSON.parse(text);
          } catch {
            throw new PdError("invalid_report", "The report isn't valid JSON.");
          }
        } else {
          report = {
            result: opts.result,
            ...(opts.ref ? { confirmationRef: opts.ref } : {}),
            ...(opts.evidence ? { evidence: opts.evidence } : {}),
            ...(opts.step ? { step: opts.step } : {}),
          } as Report;
        }
        return reportJob(await context(), jobId, report, new Date(), { filesDir: opts.filesDir });
      },
    ),
  );

/* CAPTCHAs ------------------------------------------------------------ */

const captchaCmd = program
  .command("captcha")
  .description("Simple picture CAPTCHAs: the local vision model that answers them (AGENTS.md rule 3)");
captchaCmd
  .command("ask")
  .description("Ask the local model to answer a CAPTCHA from a screenshot of only the puzzle")
  .requiredOption("--picture <file>", "a .png, .jpg or .webp screenshot of the puzzle")
  .requiredOption(
    "--prompt <text>",
    'what the puzzle asks, as the site words it, like "Select all squares with crosswalks"',
  )
  .action(
    run(async (opts: { picture: string; prompt: string }) =>
      askCaptchaModel(await context(), { picture: opts.picture, prompt: opts.prompt }),
    ),
  );
const captchaModelCmd = captchaCmd.command("model").description("Show, choose, download or remove the local model");
captchaModelCmd.command("show").action(run(async () => describeCaptchaModel(await context())));
captchaModelCmd
  .command("use <model>")
  .description(`An Ollama model with vision, like ${SUGGESTED_MODEL}`)
  .option("--url <url>", "where Ollama listens", DEFAULT_MODEL_URL)
  .action(
    run(async (model: string, opts: { url: string }) => setCaptchaModel(await context(), { model, baseUrl: opts.url })),
  );
captchaModelCmd.command("status").action(run(async () => captchaModelStatus(await context())));
captchaModelCmd
  .command("pull")
  .description("Download the model into Ollama (takes a while)")
  .action(run(async () => pullCaptchaModel(await context())));
captchaModelCmd.command("remove").action(run(async () => clearCaptchaModel(await context())));

/* the agent's browser ------------------------------------------------ */

const browserCmd = program
  .command("browser")
  .description("The agent browser's saved profile: cookies from bot checks it passed before");
browserCmd.command("show").action(run(async () => describeBrowserProfile(await context())));
browserCmd
  .command("blocks")
  .description("Each site's latest block: whose bot check, what kind, and under which pipeline")
  .action(run(async () => ({ pipeline: UNBLOCK_PIPELINE, sites: blockSummary(await context()) })));
browserCmd
  .command("forget")
  .description("Clear every site's cookies; sites may ask for their bot checks again")
  .action(run(async () => forgetBrowserProfile(await context())));

/* tasks and listings ------------------------------------------------- */

const taskCmd = program.command("task").description("Steps that need a person");

taskCmd
  .command("list")
  .option("--all", "include finished tasks", false)
  .option("--person <id>", "only this person's tasks")
  .option("--links", "include the pages to open and the steps (they hold names, so it's logged)", false)
  .action(
    run(async (opts: { all: boolean; person?: string; links: boolean }) => {
      const ctx = await context();
      queueHumanSteps(ctx);
      return listTasks(ctx, { all: opts.all, personId: opts.person, guide: opts.links });
    }),
  );

taskCmd
  .command("done <taskId>")
  .description(
    "Finish a task. Reviews take match/not_match, ID approvals yes/no, searches found (with --url)/not_listed/skip, other steps done (default)/skip.",
  )
  .addOption(new Option("--decision <decision>", "the answer").choices(ALL_DECISIONS))
  .option("--url <url...>", "with --decision found: the address of each listing that's this person")
  .action(
    run(async (taskId: string, opts: { decision?: string; url?: string[] }) =>
      completeTask(await context(), taskId, { decision: opts.decision, urls: opts.url }),
    ),
  );

program
  .command("requests")
  .description("Letters to companies and where each stands; with an id, one request's letters and answers by date")
  .argument("[id]", "a request, like cas_7k2m9q4x1c")
  .option("--person <id>", "only this person's")
  .action(
    run(async (id: string | undefined, opts: { person?: string }) =>
      id ? getCase(await context(), id) : listCases(await context(), { personId: opts.person }),
    ),
  );

program
  .command("listings")
  .description("Listings found so far. --reveal decrypts their URLs and is logged.")
  .option("--person <id>", "only this person")
  .option("--reveal", "include listing URLs", false)
  .action(
    run(async (opts: { person?: string; reveal: boolean }) =>
      listListings(await context(), { personId: opts.person, reveal: opts.reveal }),
    ),
  );

program
  .command("listing")
  .description("One listing")
  .command("add <personId> <broker> <url>")
  .description("Record a listing a person found themselves (for example on a site that needs an account)")
  .action(
    run(async (personId: string, brokerSlug: string, url: string) =>
      addListing(await context(), personId, brokerSlug, url),
    ),
  );

/* settings ----------------------------------------------------------- */

const settingsCmd = program
  .command("settings")
  .description("Check frequencies (with their token usage) and opt-out preferences");

settingsCmd
  .command("list")
  .option("--person <id>", "show one person's effective values")
  .action(run(async (opts: { person?: string }) => listUserSettings(await context(), opts.person)));

settingsCmd
  .command("set <key> <value>")
  .option("--person <id>", "override for one person instead of the household")
  .action(
    run(async (key: string, value: string, opts: { person?: string }) =>
      setUserSetting(await context(), key, value, opts.person),
    ),
  );

const agentCmd = program.command("agent").description("Agents");

agentCmd
  .command("host-plan")
  .description("For scripts/host-agent.sh: prepare a run for Claude Code on your computer")
  .option("--max-jobs <n>", "stop after this many jobs", "10")
  .action(
    run(async (opts: { maxJobs: string }) => planHostRun(await context(), Math.max(1, Number(opts.maxJobs) || 10))),
  );

agentCmd
  .command("host-part <work> <part>")
  .description("For scripts/host-agent.sh: print one part of a planned run as plain text")
  .action((work: string, part: string) => {
    try {
      process.stdout.write(hostPart(work, part));
    } catch (e) {
      printError(e);
      process.exitCode = 1;
    }
  });

agentCmd
  .command("host-model")
  .description("For scripts/host-agent.sh: the model settings from PD_OLLAMA_URL and PD_AGENT_MODEL, as lines")
  .action(async () => {
    try {
      process.stdout.write(hostModelLines(process.env, getAgentConfig(await context(), {})));
    } catch (e) {
      printError(e);
      process.exitCode = 1;
    }
  });

agentCmd
  .command("host-done <work>")
  .description("For scripts/host-agent.sh: remove a finished run's work folder")
  .action(run(async (work: string) => finishHostRun(work)));

agentCmd
  .command("show")
  .description("Which AI the agent uses, and who sees job details with it (never the key)")
  .action(run(async () => describeAgent(await context())));

agentCmd
  .command("use <provider>")
  .description(
    `Choose the agent's AI: ${AGENT_PROVIDERS.map((p) => p.id).join(", ")}. The key, if any, is read from stdin with --key-stdin`,
  )
  .option("--model <id>", "the model id, like gpt-6-luna or qwen3.5")
  .option("--base-url <url>", "the API's address (custom and ollama)")
  .option("--key-stdin", "read the API key or Claude token from stdin", false)
  .option("--clear-key", "remove the saved key", false)
  .action(
    run(async (provider: string, opts: { model?: string; baseUrl?: string; keyStdin: boolean; clearKey: boolean }) =>
      setAgentConfig(await context(), {
        provider: agentProvider(provider).id as AgentProviderId,
        model: opts.model,
        baseUrl: opts.baseUrl,
        apiKey: opts.keyStdin ? (await Bun.stdin.text()).trim() : undefined,
        clearKey: opts.clearKey,
      }),
    ),
  );

agentCmd
  .command("test")
  .description("Check the agent's AI with one small request that holds no personal details")
  .action(run(async () => testAgent(await context())));

agentCmd
  .command("mcp-config")
  .description(
    "MCP servers for an agent you run yourself (Codex, Gemini CLI, Cursor...), started through docker compose",
  )
  .option("--compose-file <path>", "compose.yaml's path on your computer, for agents started outside its folder")
  .action(run(async (opts: { composeFile?: string }) => externalAgentConfig(opts.composeFile)));

agentCmd
  .command("instructions")
  .description("The agent's instructions as plain text, for an agent you run yourself")
  .action(() => {
    process.stdout.write(agentInstructions());
  });

agentCmd
  .command("run")
  .description('Start the agent in this container to work through due jobs, with the AI from "pd agent show"')
  .option("--max-jobs <n>", "stop after this many jobs", "10")
  .option("--dry-run", "show what would run without starting the agent", false)
  .action(
    run(async (opts: { maxJobs: string; dryRun: boolean }) =>
      runAgent(await context(), { maxJobs: Math.max(1, Number(opts.maxJobs) || 10), dryRun: opts.dryRun }),
    ),
  );

/**
 * A service starts before "pd init" has run, or in passphrase mode before
 * anyone unlocked the key: wait for that instead of exiting (and restarting).
 */
/** pd serve's Unlock page while it waits for the passphrase, if it's showing one. */
let unlockPage: ReturnType<typeof serveUnlock> | null = null;

async function waitForContext(who: string, onWait?: (code: string) => void) {
  const waiting: Record<string, string> = {
    not_initialized: 'Run "pd init" to finish setup; this starts right after.',
    vault_locked:
      'The vault key is locked. Unlock it on the dashboard, or run "pd vault unlock"; this starts right after.',
  };
  let said = "";
  for (;;) {
    try {
      return await openContext(resolvePaths(), who);
    } catch (e) {
      const why = e instanceof PdError ? waiting[e.code] : undefined;
      if (!why) throw e;
      onWait?.((e as PdError).code);
      if (said !== why) print({ waiting: why });
      said = why;
      await Bun.sleep(3000);
    }
  }
}

program
  .command("serve")
  .description("Start the dashboard (localhost) and the scheduler, which runs due work every hour")
  .option("--port <port>", "port", process.env.PD_PORT ?? "4321")
  .option("--host <host>", "address to listen on", process.env.PD_LISTEN_HOST ?? "127.0.0.1")
  .option(
    "--allow-host <name>",
    "another hostname the dashboard answers to (repeatable; also PD_ALLOWED_HOSTS, comma-separated)",
    collect,
  )
  .option(
    "--secure-cookies",
    "mark the session cookie Secure, for https through a proxy",
    process.env.PD_SECURE_COOKIES === "1",
  )
  .option(
    "--phone-port <port>",
    "port for one-time links that add a redacted ID from a phone (open only while a link is)",
    process.env.PD_PHONE_PORT ?? "4322",
  )
  .option(
    "--phone-host <address>",
    "this computer's address on the network, for phone links",
    process.env.PD_PHONE_HOST,
  )
  .option("--no-phone-upload", "don't offer phone links")
  .option("--every <minutes>", "minutes between scheduler ticks", "60")
  .option("--max-jobs <n>", "jobs per agent run", "10")
  .option("--no-agent", "don't start agent runs (only queue tasks and check mail)")
  .option("--no-scheduler", "dashboard only")
  .action(
    async (opts: {
      port: string;
      host: string;
      allowHost?: string[];
      secureCookies: boolean;
      phonePort: string;
      phoneHost?: string;
      phoneUpload: boolean;
      every: string;
      maxJobs: string;
      agent: boolean;
      scheduler: boolean;
    }) => {
      try {
        const listen = {
          port: Number(opts.port),
          hostname: opts.host,
          allowedHosts: [
            ...(opts.allowHost ?? []),
            ...(process.env.PD_ALLOWED_HOSTS ?? "")
              .split(",")
              .map((h) => h.trim().toLowerCase())
              .filter(Boolean),
          ],
        };
        // Passphrase mode: the dashboard's address asks for the passphrase until it's unlocked.
        const ctx = await waitForContext("dashboard", (code) => {
          if (code === "vault_locked" && !unlockPage) {
            unlockPage = serveUnlock(resolvePaths(), { ...listen, webDir: DEFAULT_WEB_DIR });
          }
        });
        const page = unlockPage as ReturnType<typeof serveUnlock> | null;
        unlockPage = null;
        await page?.stop();
        // A helper job that restarted the app (a new key file) may have ended while it was locked.
        try {
          const held = page?.held();
          if (held) helperProgress(ctx, held.id, held);
          settleKeyJob(ctx);
        } catch {}
        const s = serve(ctx, {
          ...listen,
          secureCookies: opts.secureCookies,
          // In Docker the container restarts and opens the restored data. Elsewhere nothing would
          // start it again, so the dashboard says to restore with pd restore instead.
          restartAfterRestore: existsSync("/.dockerenv") ? () => process.exit(0) : undefined,
          externalAgent: { config: externalAgentConfig, instructions: agentInstructions },
          phoneUpload: opts.phoneUpload && {
            port: Number(opts.phonePort) || 4322,
            advertiseHost: opts.phoneHost || undefined,
            inContainer: process.env.PD_CONTAINER === "1",
          },
          scheduler: opts.scheduler && {
            everyMinutes: Number(opts.every) || 60,
            maxJobsPerRun: Math.max(1, Number(opts.maxJobs) || 10),
            runAgent: opts.agent ? (c, o) => runAgent(c, { ...o, prepared: true }) : undefined,
          },
        });
        print({ serving: s.url, scheduler: opts.scheduler });
      } catch (e) {
        printError(e);
        // An Unlock page still up would keep this running and hide the error: stop, so Docker starts it again.
        process.exit(1);
      }
    },
  );

program
  .command("dashboard")
  .description("The dashboard")
  .command("password")
  .description("Set the dashboard password (read from stdin)")
  .action(
    run(async () => {
      const password = (await Bun.stdin.text()).trim();
      await setPassword(await context(), password);
      return { set: true };
    }),
  );

program
  .command("backup")
  .description("Write one encrypted archive of everything (needs the same key to restore)")
  .requiredOption("--out <file>", "where to write it, like /data/backups/2026-12-06.bbbackup")
  .action(run(async (opts: { out: string }) => writeBackup(await context(), opts.out)));

program
  .command("restore <archive>")
  .description('Restore a backup into an empty data folder, using the key it was made with ("-" reads stdin)')
  .action(
    run(async (archive: string) =>
      restoreBackup(resolvePaths(), archive === "-" ? new Uint8Array(await Bun.stdin.arrayBuffer()) : archive),
    ),
  );

program
  .command("mcp")
  .description("Serve these commands as MCP tools over stdio, for agents that prefer tools to a shell")
  .option("--max-jobs <n>", "hand out at most this many jobs in this session")
  .option("--files-dir <dir>", "where jobs put handed-out files; evidence has to be in it, and is deleted once sealed")
  .option("--run <id>", "the agent run that started this server, so its jobs are counted to it")
  .action(async (opts: { maxJobs?: string; filesDir?: string; run?: string }) => {
    try {
      await serveMcp(actor(), {
        maxJobs: opts.maxJobs ? Math.max(1, Number(opts.maxJobs) || 1) : undefined,
        filesDir: opts.filesDir,
        run: opts.run,
      });
    } catch (e) {
      print({ error: { code: e instanceof PdError ? e.code : "internal", message: (e as Error).message } });
      process.exitCode = 1;
    }
  });

await program.parseAsync();
