#!/usr/bin/env bun
import { join } from "node:path";
import {
  addIdentifier,
  addPerson,
  editPerson,
  generateKey,
  getPerson,
  type IdentifierInput,
  initialize,
  listJurisdictions,
  listPeople,
  loadCatalog,
  openContext,
  PdError,
  parseIdentifierKind,
  removeIdentifier,
  removePerson,
  resolvePaths,
  sodiumReady,
  status,
  toRecoveryCode,
  writeKeyFile,
} from "@broker-break/core";
import { Command, Option } from "commander";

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
  .description("Create only the vault key file (for Docker, before the first start). Prints the recovery code.")
  .requiredOption("--out <file>", "where to write the key")
  .action(
    run(async (opts: { out: string }) => {
      await sodiumReady;
      const key = generateKey();
      writeKeyFile(opts.out, key);
      return {
        keyFile: opts.out,
        recoveryCode: toRecoveryCode(key),
        notice: "Save this recovery code in a password manager now. It's the only way back in if the key file is lost.",
      };
    }),
  );

/* person ----------------------------------------------------------- */

const personCmd = program.command("person").description("Manage the people this install protects");

personCmd
  .command("add")
  .description("Add a person. Pass --consent once they've said yes; without it they stay inactive.")
  .requiredOption("--name <name>", "display name, shown on the dashboard")
  .requiredOption("--state <state>", "where they live (only AZ is enabled in this version)")
  .option("--consent", "they agreed to be searched for and opted out", false)
  .option("--legal-name <name>", "full legal name, used to search", collect)
  .option("--alias <name>", "past or other names (repeatable)", collect)
  .option("--email <email>", "email address (repeatable)", collect)
  .option("--phone <phone>", "phone number (repeatable)", collect)
  .option("--address <address>", "current address (repeatable)", collect)
  .option("--past-address <address>", "a previous address (repeatable)", collect)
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
  .action(
    run(async (id: string, opts) =>
      editPerson(await context(), id, {
        displayName: opts.name,
        jurisdiction: opts.state,
        consent: opts.consent,
        active: opts.activate ? true : opts.deactivate ? false : undefined,
      }),
    ),
  );

personCmd
  .command("remove <id>")
  .description("Delete a person and everything stored about them")
  .requiredOption("--yes", "confirm the deletion")
  .action(run(async (id: string) => removePerson(await context(), id)));

const identifierCmd = personCmd.command("identifier").description("Add or remove a person's identifiers");

identifierCmd
  .command("add <personId>")
  .requiredOption("--kind <kind>", "name, alias, email, phone, address, dob or relative")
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
  .description("US states and which are enabled")
  .action(run(() => listJurisdictions()));

const brokersCmd = program.command("brokers").description("The broker catalog");
const defaultBrokersDir = process.env.PD_BROKERS_DIR ?? join(import.meta.dir, "..", "..", "..", "brokers");

brokersCmd
  .command("validate")
  .description("Check every broker YAML file against the schema")
  .option("--dir <dir>", "catalog folder", defaultBrokersDir)
  .action(
    run((opts: { dir: string }) => {
      const { brokers, problems } = loadCatalog(opts.dir);
      if (problems.length) {
        throw new PdError("catalog_invalid", `${problems.length} problem(s) in the broker catalog.`, { problems });
      }
      return { ok: true, brokers: brokers.length };
    }),
  );

await program.parseAsync();
