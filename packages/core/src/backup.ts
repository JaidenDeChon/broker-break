import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { audit } from "./audit";
import { dbFile, type Paths } from "./config";
import type { Context } from "./context";
import { PdError } from "./errors";
import { readKeyFile, sodiumReady, Vault } from "./vault";

/**
 * One encrypted archive of everything: a consistent copy of the database
 * (VACUUM INTO keeps it encrypted with the same key) plus the sealed
 * evidence files, all sealed again as one blob with the vault key. Restoring
 * needs the same key file or recovery code.
 *
 * The archive is built in memory, so a backup needs free memory of about
 * twice the data folder's size. That's fine for a household's data; a very
 * large evidence folder would want streaming instead.
 */

const MAGIC = Buffer.from("BROKERBREAK-BACKUP-1\n");
const CONTEXT = "backup.archive";

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : e.isFile() ? [join(dir, e.name)] : [],
  );
}

function pack(entries: { path: string; data: Uint8Array }[]): Uint8Array {
  const parts: Buffer[] = [];
  for (const e of entries) {
    const name = Buffer.from(e.path);
    const head = Buffer.alloc(12);
    head.writeUInt32BE(name.length, 0);
    head.writeBigUInt64BE(BigInt(e.data.length), 4);
    parts.push(head, name, Buffer.from(e.data));
  }
  return Buffer.concat(parts);
}

function unpack(buf: Uint8Array): { path: string; data: Uint8Array }[] {
  const b = Buffer.from(buf);
  const out: { path: string; data: Uint8Array }[] = [];
  let at = 0;
  while (at < b.length) {
    if (at + 12 > b.length) throw new PdError("not_a_backup", "The backup is cut short.");
    const nameLen = b.readUInt32BE(at);
    const dataLen = Number(b.readBigUInt64BE(at + 4));
    at += 12;
    if (at + nameLen + dataLen > b.length) throw new PdError("not_a_backup", "The backup is cut short.");
    const path = b.subarray(at, at + nameLen).toString();
    at += nameLen;
    out.push({ path, data: b.subarray(at, at + dataLen) });
    at += dataLen;
  }
  return out;
}

/** Builds the archive in memory. The data stays usable while it runs. */
export function createBackup(ctx: Context): Uint8Array {
  const tmp = join(ctx.paths.dataDir, `.backup-${process.pid}-${Date.now()}.db`);
  try {
    ctx.db.$client.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
    const evidence = walk(join(ctx.paths.dataDir, "evidence")).map((f) => ({
      path: relative(ctx.paths.dataDir, f).split(sep).join("/"),
      data: readFileSync(f),
    }));
    const payload = pack([{ path: "broker-break.db", data: readFileSync(tmp) }, ...evidence]);
    const sealed = Buffer.concat([MAGIC, Buffer.from(ctx.vault.sealBytes(payload, CONTEXT))]);
    audit(ctx.db, ctx.actor, "backup.create", "backup", null, { files: evidence.length + 1, bytes: sealed.length });
    return sealed;
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function writeBackup(ctx: Context, out: string) {
  const data = createBackup(ctx);
  mkdirSync(dirname(resolve(out)), { recursive: true });
  writeFileSync(out, data, { mode: 0o600 });
  return { file: resolve(out), bytes: data.length };
}

/**
 * Restores an archive into an empty data folder. Run with the key file the
 * backup was made with (restore it from the recovery code first if needed).
 */
export async function restoreBackup(paths: Paths, archive: string | Uint8Array) {
  const db = dbFile(paths);
  // The database and its -wal/-shm/-journal companions: any of them means the folder is in use.
  const dbName = basename(db);
  if (
    existsSync(paths.dataDir) &&
    readdirSync(paths.dataDir).some((f) => f.startsWith(dbName) && !f.endsWith(".restoring"))
  ) {
    throw new PdError("data_exists", "The data folder already has a database. Restore into an empty folder.");
  }
  const raw = Buffer.from(typeof archive === "string" ? readFileSync(archive) : archive);
  if (!raw.subarray(0, MAGIC.length).equals(MAGIC))
    throw new PdError("not_a_backup", "That file isn't a Broker Break backup.");
  await sodiumReady;
  const vault = new Vault(readKeyFile(paths.keyFile));
  let payload: Uint8Array;
  try {
    payload = vault.openBytes(raw.subarray(MAGIC.length), CONTEXT);
  } catch {
    throw new PdError("vault_key_mismatch", "This backup was made with a different vault key.");
  }
  const root = resolve(paths.dataDir) + sep;
  const entries = unpack(payload);
  for (const e of entries) {
    const target = resolve(paths.dataDir, e.path);
    if (!target.startsWith(root)) throw new PdError("not_a_backup", "The backup has a bad path in it.");
  }
  if (!entries.some((e) => resolve(paths.dataDir, e.path) === db)) {
    throw new PdError("not_a_backup", "The backup has no database in it.");
  }
  // The database is written under a temporary name and renamed into place last:
  // a restore that stops partway leaves no database, so it can simply be run again.
  for (const e of entries) {
    const target = resolve(paths.dataDir, e.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target === db ? `${db}.restoring` : target, e.data, { mode: 0o600 });
  }
  renameSync(`${db}.restoring`, db);
  return { restored: entries.length, bytes: entries.reduce((n, e) => n + e.data.length, 0) };
}
