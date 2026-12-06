import { closeSync, existsSync, mkdirSync, openSync, readSync } from "node:fs";
import { dirname, join } from "node:path";
// "better-sqlite3" is aliased to better-sqlite3-multiple-ciphers in package.json,
// so Drizzle's driver gets SQLite3 Multiple Ciphers. Bun's built-in SQLite is
// statically linked on Linux and can't load the cipher library (see docs/spikes.md).
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { PdError } from "../errors";
import * as schema from "./schema";

export type Db = ReturnType<typeof openDb>;
/** A transaction handle, usable wherever a write needs to join the caller's transaction. */
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

const MIGRATIONS = join(import.meta.dir, "..", "..", "migrations");
const PLAINTEXT_HEADER = "SQLite format 3\0";

/** True when the file is an unencrypted SQLite database (made before encryption existed). */
function isPlaintextDb(file: string): boolean {
  if (!existsSync(file)) return false;
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(16);
    readSync(fd, buf, 0, 16, 0);
    return buf.toString("latin1") === PLAINTEXT_HEADER;
  } finally {
    closeSync(fd);
  }
}

const keyPragma = (dbKey: Uint8Array) => `"x'${Buffer.from(dbKey).toString("hex")}'"`;

/**
 * Opens (or creates) the encrypted database and applies pending migrations.
 * The whole file, including the WAL, is encrypted with ChaCha20-Poly1305 by
 * SQLite3 Multiple Ciphers. `dbKey` is a 32-byte key derived from the vault key.
 */
export function openDb(file: string, dbKey: Uint8Array) {
  if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
  if (file !== ":memory:" && isPlaintextDb(file)) encryptInPlace(file, dbKey);

  const sqlite = new Database(file);
  sqlite.pragma("cipher = 'chacha20'");
  sqlite.pragma(`key = ${keyPragma(dbKey)}`);
  try {
    sqlite.prepare("SELECT count(*) FROM sqlite_master").get();
  } catch {
    sqlite.close();
    throw new PdError(
      "vault_key_mismatch",
      'The database can\'t be opened with this vault key. Restore the right key file, or use your recovery code with "pd init --recover".',
    );
  }
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("foreign_keys = ON");
  sqlite.pragma("busy_timeout = 5000");
  const db = drizzle(sqlite, { schema });
  migrate(db, { migrationsFolder: MIGRATIONS });
  return db;
}

/** One-time upgrade of a phase 1 plaintext database to an encrypted one. */
function encryptInPlace(file: string, dbKey: Uint8Array) {
  const sqlite = new Database(file);
  try {
    sqlite.pragma("journal_mode = DELETE");
    sqlite.pragma("cipher = 'chacha20'");
    sqlite.pragma(`rekey = ${keyPragma(dbKey)}`);
  } finally {
    sqlite.close();
  }
}

export { schema };
