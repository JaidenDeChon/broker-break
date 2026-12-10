import { existsSync } from "node:fs";
import { type Actor, audit, requirePerson } from "./audit";
import { dbFile, type Paths } from "./config";
import { type Db, openDb } from "./db";
import { PdError } from "./errors";
import { getSetting, setSetting } from "./settings";
import {
  databaseKey,
  fromRecoveryCode,
  generateKey,
  readKey,
  sodiumReady,
  toRecoveryCode,
  Vault,
  writeKeyFile,
} from "./vault";

export interface Context {
  db: Db;
  vault: Vault;
  actor: Actor;
  paths: Paths;
}

const KEY_ID = "vault.key_id";
const RECOVERY_SHOWN = "vault.recovery_code_shown_at";

/** Opens an initialized install. Fails if "pd init" hasn't run or the key doesn't match. */
export async function openContext(paths: Paths, actor: Actor): Promise<Context> {
  await sodiumReady;
  if (!existsSync(dbFile(paths))) {
    throw new PdError("not_initialized", `No database in ${paths.dataDir}. Run "pd init" first.`);
  }
  const key = readKey(paths);
  const vault = new Vault(key);
  const db = openDb(dbFile(paths), databaseKey(key));
  const expected = getSetting<string>(db, KEY_ID);
  if (!expected)
    throw new PdError("not_initialized", 'The database exists but "pd init" never finished. Run it again.');
  if (expected !== vault.id) {
    throw new PdError(
      "vault_key_mismatch",
      'This vault key doesn\'t match the database. Restore the right key file, or use your recovery code with "pd init --recover".',
    );
  }
  return { db, vault, actor, paths };
}

/**
 * The recovery code, again, for a person signed in to the dashboard (the
 * caller checks their password first). Logged, like "pd init
 * --show-recovery-code".
 */
export function showRecoveryCode(ctx: Context): { recoveryCode: string } {
  requirePerson(ctx.actor, "see the recovery code");
  const code = toRecoveryCode(readKey(ctx.paths));
  setSetting(ctx.db, RECOVERY_SHOWN, new Date().toISOString());
  audit(ctx.db, ctx.actor, "vault.recovery_code_shown", "vault", ctx.vault.id);
  return { recoveryCode: code };
}

export interface InitResult {
  dataDir: string;
  keyFile: string;
  keyCreated: boolean;
  databaseCreated: boolean;
  /** Present only the first time, or when asked for again. Save it somewhere safe. */
  recoveryCode?: string;
}

/**
 * Sets up the key and database. Safe to run again: it reuses an existing key
 * (for example one created by the install script as a Docker secret) and
 * never overwrites one.
 */
export async function initialize(
  paths: Paths,
  opts: { actor: Actor; recoveryCode?: string; showRecoveryCode?: boolean },
): Promise<InitResult> {
  await sodiumReady;
  const keyExists = existsSync(paths.keyFile);
  if (keyExists && opts.recoveryCode) {
    throw new PdError("vault_key_exists", `A key already exists at ${paths.keyFile}. Move it aside before recovering.`);
  }
  const key = keyExists ? readKey(paths) : opts.recoveryCode ? fromRecoveryCode(opts.recoveryCode) : generateKey();
  const vault = new Vault(key);

  const databaseCreated = !existsSync(dbFile(paths));
  const db = openDb(dbFile(paths), databaseKey(key));
  const existingId = getSetting<string>(db, KEY_ID);
  if (existingId && existingId !== vault.id) {
    throw new PdError("vault_key_mismatch", "That key doesn't match this database, so nothing was written.");
  }
  // Write the key only after it is known to match, so a typo can't replace a good key.
  if (!keyExists) writeKeyFile(paths.keyFile, key);
  const keyCreated = !keyExists;
  if (!existingId) setSetting(db, KEY_ID, vault.id);

  const alreadyShown = getSetting<string>(db, RECOVERY_SHOWN);
  const show = !opts.recoveryCode && (!alreadyShown || opts.showRecoveryCode === true);
  if (show) setSetting(db, RECOVERY_SHOWN, new Date().toISOString());

  audit(db, opts.actor, "init", "vault", vault.id, {
    keyCreated,
    databaseCreated,
    recovered: Boolean(opts.recoveryCode),
    recoveryCodeShown: show,
  });

  return {
    dataDir: paths.dataDir,
    keyFile: paths.keyFile,
    keyCreated,
    databaseCreated,
    ...(show ? { recoveryCode: toRecoveryCode(key) } : {}),
  };
}
